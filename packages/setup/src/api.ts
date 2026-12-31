// The broker's REST API, and which addresses it may be asked at.
import { sameBroker } from "@sessionweave/remote-core";
import { clean, complain, type Io } from "./io.ts";

const TIMEOUT_MS = 15_000;
const MAX_ANSWER = 64 * 1024;
// An address that can be repeated in a command: no shell characters.
const PLAIN_URL_RE = /^https?:\/\/[A-Za-z0-9._~:/[\]-]+$/i;

/** An error the broker answered with; `code` is empty when the answer did not come from a broker (a proxy, say). */
export class BrokerError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export class NetworkError extends Error {}
export class AddressError extends Error {}

/** Worth asking again: nothing was decided. */
export function isTransient(e: unknown): boolean {
  return e instanceof NetworkError || (e instanceof BrokerError && (e.status === 429 || !e.code));
}

/**
 * The broker's base address (no trailing `/` or `/mcp`), or AddressError. The refused text is never repeated: it may
 * hold a secret.
 */
export function brokerAddress(url: string): string {
  if (/[^!-~]|[?#]/.test(url)) {
    throw new AddressError('The broker address must be plain ASCII, without spaces, "?" or "#". Nothing was requested.');
  }
  if (/^https?:\/\/[^/]*@/i.test(url)) {
    throw new AddressError("The broker address must not contain a user name or a password. Nothing was requested.");
  }
  if (!sameBroker(url, url)) {
    throw new AddressError("This is not a broker address: it must start with http:// or https:// and name a host. Nothing was requested.");
  }
  return url.replace(/\/+$/, "").replace(/(:\/\/[^/]+.*)\/mcp$/, "$1");
}

/** The address as the approval page compares it: origin and path, without a trailing slash. */
export function pageAddress(base: string): string {
  const u = new URL(base);
  return (u.origin + u.pathname).replace(/\/+$/, "");
}

export function forCommand(url: string): string {
  return PLAIN_URL_RE.test(url) ? url : "<broker URL>";
}

const warned = new WeakMap<Io, Set<string>>();

function warnPlainHttp(io: Io, base: string): void {
  const u = new URL(base);
  if (u.protocol !== "http:" || u.hostname === "localhost" || u.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(u.hostname)) return;
  const seen = warned.get(io) ?? new Set<string>();
  warned.set(io, seen);
  if (seen.has(u.host)) return;
  seen.add(u.host);
  complain(io, `Warning: ${u.host} is plain http: the token travels unencrypted.`);
}

export interface Me {
  account_id: string; name: string; token_id: string; remote_owner: boolean;
  /** The tokens this one hangs under, nearest first; empty on a broker that does not say. */
  made_by: string[];
}

function madeBy(current: any, tokens: unknown): string[] {
  const list: any[] = Array.isArray(tokens) ? tokens : [];
  const chain: string[] = [];
  let id = current?.minted_by;
  while (typeof id === "string" && id && !chain.includes(id)) {
    chain.push(id);
    id = list.find((t) => t?.token_id === id)?.minted_by;
  }
  return chain;
}

export class Broker {
  readonly base: string;
  private readonly io: Io;

  constructor(io: Io, url: string) {
    this.io = io;
    this.base = brokerAddress(url);
    warnPlainHttp(io, this.base);
  }

  info(): Promise<any> { return this.request("GET", "/v1/info"); }
  start(body: Record<string, string>): Promise<any> { return this.request("POST", "/v1/device-logins", { body }); }
  poll(deviceCode: string): Promise<any> { return this.request("POST", "/v1/device-logins/token", { body: { device_code: deviceCode } }); }

  async me(token: string): Promise<Me> {
    const a = await this.request("GET", "/v1/me", { token });
    if (typeof a?.account_id !== "string" || typeof a.name !== "string") throw new NetworkError(`${this.base} did not answer like a SessionWeave broker.`);
    return {
      account_id: a.account_id,
      name: clean(a.name, 64),
      token_id: typeof a.current_token?.token_id === "string" ? a.current_token.token_id : "",
      remote_owner: a.current_token?.remote_owner === true,
      made_by: madeBy(a.current_token, a.tokens),
    };
  }

  async revoke(token: string, tokenId: string): Promise<void> {
    await this.request("DELETE", `/v1/me/tokens/${encodeURIComponent(tokenId)}`, { token });
  }

  private async request(method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<any> {
    // The HTTP library quotes a header it refuses, token included.
    if (opts.token !== undefined && !/^[!-~]+$/.test(opts.token)) throw new BrokerError(401, "permission_denied", "the token is not valid");
    let status: number;
    let ok: boolean;
    let text: string;
    try {
      const res = await this.io.fetch(`${this.base}${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          ...(opts.token === undefined ? {} : { Authorization: `Bearer ${opts.token}` }),
          ...(opts.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      });
      status = res.status;
      ok = res.ok;
      text = await readCapped(res);
    } catch (e) {
      if (e instanceof TooLarge) throw new NetworkError(`The answer of ${this.base} is too large.`);
      const cause = (e as { cause?: { code?: unknown; message?: unknown } }).cause;
      const reason = (e as Error).name === "TimeoutError" ? "no answer in time" : clean(cause?.code ?? cause?.message ?? "the request failed", 100);
      throw new NetworkError(`Could not reach ${this.base}: ${reason}.`);
    }
    let answer: any = null;
    try { answer = JSON.parse(text); } catch { /* not JSON */ }
    if (!ok) {
      // Longer than a code can be, so that one cut to size is not taken for a code.
      const code = typeof answer?.error?.code === "string" ? clean(answer.error.code) : "";
      throw new BrokerError(status, code, clean(answer?.error?.message));
    }
    if (status !== 204 && (answer === null || typeof answer !== "object")) {
      throw new NetworkError(`${this.base} did not answer like a SessionWeave broker.`);
    }
    return answer;
  }
}

class TooLarge extends Error {}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_ANSWER) throw new TooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
