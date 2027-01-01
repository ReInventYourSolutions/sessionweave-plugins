// A broker on 127.0.0.1 that follows the shared contract: device logins, /v1/me and token revocation.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";

export interface Token { token: string; token_id: string; account_id: string; name: string; remote_owner: boolean; revoked: boolean; minted_by: string | null }
export interface Call { method: string; path: string; token: string | null; body: any }
export interface DeviceRequest {
  device_code: string; user_code: string; account_name: string | null; label: string; body: any;
  state: "pending" | "approved" | "denied" | "expired"; account?: string;
}

export class FakeBroker {
  url = "";
  info: { device_login?: boolean; login_url: string | null } = { device_login: true, login_url: "https://cockpit.example.com/connect" };
  autoApprove = false;
  /** A broker that says which token made a token, and ends what a revoked one made. False: an older one. */
  cascade = false;
  interval = 5;
  tokens: Token[] = [];
  requests: DeviceRequest[] = [];
  calls: Call[] = [];
  /** Answers given, in order, before the normal behaviour: `"METHOD /path"` -> [status, body]. */
  overrides = new Map<string, Array<[number, unknown, Record<string, string>?]>>();
  /** Every secret ever issued: no command may print one. */
  secrets: string[] = [];
  onCall: (call: Call) => void = () => {};
  private delays = new Map<string, number[]>();
  private server = createServer((req, res) => void this.handle(req, res));

  async start(): Promise<this> {
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void { this.server.closeAllConnections(); this.server.close(); }

  addToken(name = "ada", opts: { remote_owner?: boolean; minted_by?: string } = {}): Token {
    const t: Token = {
      token: `swa_${randomBytes(32).toString("base64url")}`, token_id: `tok_${randomBytes(4).toString("hex")}`,
      account_id: `acc_${name}`, name, remote_owner: opts.remote_owner ?? false, revoked: false, minted_by: opts.minted_by ?? null,
    };
    this.tokens.push(t);
    this.secrets.push(t.token);
    return t;
  }

  override(route: string, status: number, body: unknown, headers?: Record<string, string>): void {
    const list = this.overrides.get(route) ?? [];
    list.push([status, body, headers]);
    this.overrides.set(route, list);
  }

  fail(route: string, status: number, code: string, message = code): void { this.override(route, status, { error: { code, message } }); }

  /** The next answers of a route are held back this long, one value each. */
  delay(route: string, ...ms: number[]): void { this.delays.set(route, ms); }

  approve(account = "ada"): void { const r = this.requests.at(-1)!; r.state = "approved"; r.account = account; }
  deny(): void { this.requests.at(-1)!.state = "denied"; }
  expire(): void { this.requests.at(-1)!.state = "expired"; }

  private revokeTree(t: Token): void {
    t.revoked = true;
    if (this.cascade) for (const made of this.tokens.filter((x) => x.minted_by === t.token_id && !x.revoked)) this.revokeTree(made);
  }

  count(route: string): number { return this.calls.filter((c) => `${c.method} ${c.path}` === route).length; }
  deletes(): string[] { return this.calls.filter((c) => c.method === "DELETE").map((c) => c.path); }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const path = req.url ?? "";
    const auth = req.headers.authorization;
    const call: Call = { method: req.method ?? "", path, token: auth?.startsWith("Bearer ") ? auth.slice(7) : null, body: raw ? JSON.parse(raw) : null };
    this.calls.push(call);
    this.onCall(call);
    const held = this.delays.get(`${call.method} ${path}`)?.shift() ?? 0;
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}): void => {
      setTimeout(() => answer(status, body, headers), held);
    };
    const answer = (status: number, body?: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
      res.end(body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body));
    };
    const error = (status: number, code: string): void => send(status, { error: { code, message: code } });
    const route = `${call.method} ${path}`;
    const next = this.overrides.get(route)?.shift();
    if (next) return send(...next);

    if (route === "GET /v1/info") {
      const capabilities = this.info.device_login === undefined ? {} : { device_login: this.info.device_login };
      return send(200, { name: "sessionweave", capabilities, login_url: this.info.login_url, broker_id: "brk_0123456789abcdef" });
    }
    if (route === "POST /v1/device-logins") {
      const linked = this.info.login_url !== null;
      const r: DeviceRequest = {
        device_code: `swd_${randomBytes(32).toString("base64url")}`, user_code: "BCDF-GHJK",
        account_name: call.body.account_name ?? null, label: call.body.label ?? "", body: call.body,
        state: this.autoApprove ? "approved" : "pending", account: call.body.account_name,
      };
      this.requests.push(r);
      this.secrets.push(r.device_code);
      return send(201, {
        device_code: r.device_code,
        user_code: this.autoApprove ? null : r.user_code,
        verification_url: this.autoApprove || !linked ? null : `${this.info.login_url}#code=${r.user_code}&broker=brk_0123456789abcdef`,
        expires_in: linked ? 900 : 86400, interval: this.interval, status: r.state,
      });
    }
    if (route === "POST /v1/device-logins/token") {
      const r = this.requests.find((x) => x.device_code === call.body.device_code);
      if (!r) return send(200, { status: "expired" });
      if (r.state === "pending") return send(200, { status: "pending", interval: this.interval });
      if (r.state !== "approved") return send(200, { status: r.state });
      this.requests.splice(this.requests.indexOf(r), 1);
      const t = this.addToken(r.account ?? "ada");
      return send(200, { status: "approved", token: t.token, token_id: t.token_id, account_id: t.account_id, account_name: t.name, label: r.label });
    }
    const me = this.tokens.find((t) => t.token === call.token && !t.revoked);
    if (!me) return error(401, "permission_denied");
    if (route === "GET /v1/me") {
      const view = (t: Token) => ({
        token_id: t.token_id, account_id: t.account_id, remote_owner: t.remote_owner,
        ...(this.cascade ? { minted_by: t.minted_by } : {}),
      });
      const tokens = this.tokens.filter((t) => t.account_id === me.account_id).map(view);
      return send(200, { account_id: me.account_id, name: me.name, status: "active", tokens, current_token: view(me) });
    }
    const id = /^\/v1\/me\/tokens\/([^/]+)$/.exec(path)?.[1];
    if (call.method === "DELETE" && id) {
      const target = this.tokens.find((t) => t.token_id === id && t.account_id === me.account_id);
      if (!target) return error(404, "token_not_found");
      this.revokeTree(target);
      return send(204);
    }
    return error(404, "not_found");
  }
}
