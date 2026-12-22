import WebSocket from "ws";
import { TranscriptBatcher, type TranscriptEntry } from "./transcript.ts";
import type { PersistedState } from "./state.ts";

export type Runtime = "claude" | "opencode" | "pi";

/** An error from the broker (or the network), carrying the broker's error code. Never contains tokens. */
export class RemoteError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "RemoteError";
    this.code = code;
    this.status = status;
  }
}

export interface RegisterOptions {
  name?: string;
  runtime: Runtime;
  agentLabel: string;
  machine: string;
  inbound: boolean;
  permissions: boolean;
  reclaimToken?: string;
  /**
   * The ID this conversation had before (from the saved state). Sent as `name` together with the reclaim
   * token: a broker that lost the token (restart, over an hour) grants the ID by name if it is still free.
   * An explicit `name` wins.
   */
  previousId?: string;
}
export interface Registration {
  remoteSessionId: string;
  sessionId: string;
  participantId: string;
  participantToken: string;
  reclaimToken: string;
}
export interface InboundMessage {
  message_id: string;
  origin: "cockpit" | "peer";
  from_rsid?: string;
  from_label?: string;
  text: string;
}
/** `remote.sent`: the owner wrote `@rs-x ...` in this conversation's chat in the Cockpit; informational. */
export interface SentNotice { message_id: string; to: string; to_label?: string; text: string }
export interface PermissionAnswer { request_id: string; decision: "allow" | "deny" }
export interface PermissionRequest { request_id: string; tool: string; summary: string }
export type ConnectionState = "online" | "reconnecting";
export interface ConnectHandlers {
  onState?: (state: ConnectionState) => void;
  /** The remote session is gone for good (grace elapsed or the broker refuses the token). Re-register (reclaim) to continue. */
  onExpired?: (reason: ExpiredReason) => void;
  /** An onMessage / onPermissionAnswer handler threw; the event is still acknowledged. */
  onError?: (err: unknown) => void;
  /** The owner sent a message to another remote session from this conversation's Cockpit chat (informational). */
  onSent?: (sent: SentNotice) => void | Promise<void>;
}
export type ConnectOutcome = "connected" | "expired" | "closed" | "superseded";
export type ExpiredReason =
  | "grace_expired" | "not_found" | "refused" | "removed"
  | "token_revoked" | "token_expired" | "account_disabled";

const NEW_LINE = "Get a new line from the Cockpit → Remote sessions → Connect an agent, then run the command again.";
const TOKEN_TEXT = "this machine's SessionWeave token was revoked or expired. " + NEW_LINE;
const DISABLED_TEXT = "your SessionWeave account is disabled. Ask an administrator to enable it, then run the command again.";

/** One text for a remote session the broker ended because of its token or account; null for any other reason. */
export function stoppedText(reason: ExpiredReason): string | null {
  if (reason === "token_revoked" || reason === "token_expired") return `Remote control stopped: ${TOKEN_TEXT}`;
  if (reason === "account_disabled") return `Remote control stopped: ${DISABLED_TEXT}`;
  return null;
}

/** The broker's address for a message to the user: scheme, host and port only (never a path, credentials or token). */
function shownAddress(url: string | undefined): string {
  try { return new URL(url ?? "").origin; } catch { return "the configured address"; }
}

/**
 * One text for a register call that failed for a reason the user can act on: the token or account (401), a broker too old to
 * have remote sessions (a plain 404 with no error code), or a broker that cannot be reached (named by address). Null otherwise.
 */
export function startFailureText(e: unknown, brokerUrl?: string): string | null {
  if (!(e instanceof RemoteError)) return null;
  if (e.code === "remote_session_account_disabled") return `Remote control could not start: ${DISABLED_TEXT}`;
  if (e.status === 401 || e.code === "remote_session_token_revoked" || e.code === "remote_session_token_expired") return `Remote control could not start: ${TOKEN_TEXT}`;
  if (e.status === 404 && e.code === "http_404") {
    return "Remote control could not start: this broker does not support remote sessions (it needs SessionWeave broker 0.40.0 or later). Ask whoever runs it to update it.";
  }
  if (e.code === "network_error") {
    return `Remote control could not start: the broker at ${shownAddress(brokerUrl)} cannot be reached (${e.status === 0 && /did not answer/.test(e.message) ? "no answer in time" : "connection failed"}). Check the address in ~/.sessionweave/remote/config.json and that the broker is running.`;
  }
  return null;
}

const CLOSE_REASONS: Record<string, ExpiredReason> = {
  remote_session_token_revoked: "token_revoked", remote_session_token_expired: "token_expired",
  remote_session_account_disabled: "account_disabled",
};
/** A clean close whose reason starts with `remote_session_` is the broker ending the session on purpose: final. */
function closeFatal(code: number, reason: string): ExpiredReason | null {
  const known = FATAL_CLOSE.get(code);
  if (known) return known;
  if (reason.startsWith("remote_session_")) return CLOSE_REASONS[reason] ?? "removed";
  return null;
}
export interface ReconnectOptions {
  baseMs?: number; maxMs?: number; graceMs?: number;
  /** Ping interval (default 30 s) and pong deadline (default 10 s); a missed pong is treated as a drop. */
  pingMs?: number; pongTimeoutMs?: number;
}

export interface RemoteClientOptions {
  brokerUrl: string;
  accountToken: string;
  /** Called with `{remote_session_id, reclaim_token}` after register and after a rename. */
  persist?: (state: PersistedState) => void;
  /** Backoff: base 500 ms doubling to 10 s; gives up after graceMs (default 120 s, the broker grace). */
  reconnect?: ReconnectOptions;
  /** Minimum gap between transcript posts (default 500 ms). */
  transcriptIntervalMs?: number;
  /** Timeout of every REST call (default 15 s); a hung broker raises RemoteError network_error. */
  requestTimeoutMs?: number;
}

const RSID_RE = /^rs-[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
// The broker only closes with 4410 after accept; the others are kept defensively.
const FATAL_CLOSE = new Map<number, ExpiredReason>([[4401, "refused"], [4403, "refused"], [4404, "not_found"], [4410, "removed"]]);
const SEEN_MAX = 1000;
const FIELD_MAX_CHARS = 80; // the broker refuses longer agent_label / machine values
const REFUSALS_BEFORE_EXPIRY = 3;

export class RemoteClient {
  private readonly base: string;
  private readonly accountToken: string;
  private readonly requestTimeoutMs: number;
  private readonly persist?: (state: PersistedState) => void;
  private readonly rc: Required<ReconnectOptions>;
  private reg: Registration | null = null;
  private readonly batcher: TranscriptBatcher;

  private ws: WebSocket | null = null;
  private closed = true;
  private lastAckedSeq = 0;
  private seen = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private hbTimer: ReturnType<typeof setInterval> | null = null;
  private gen = 0;
  private abortPending: ((o: ConnectOutcome) => void) | null = null;
  private isExpired = false;

  constructor(opts: RemoteClientOptions) {
    this.base = opts.brokerUrl.replace(/\/+$/, "");
    this.accountToken = opts.accountToken;
    this.persist = opts.persist;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 15_000;
    this.rc = { baseMs: 500, maxMs: 10_000, graceMs: 120_000, pingMs: 30_000, pongTimeoutMs: 10_000, ...opts.reconnect };
    this.batcher = new TranscriptBatcher(
      (entries) => this.asPlugin("POST", (id) => `/v1/remote-sessions/${id}/transcript`, { entries }).then(() => undefined),
      opts.transcriptIntervalMs ?? 500,
    );
  }

  /** The current remote session ID (follows renames); null before register. */
  get remoteSessionId(): string | null { return this.reg && !this.isExpired ? this.reg.remoteSessionId : null; }
  /** True once connect() reported expiry (the broker freed the id). register() with the reclaim token clears it. */
  get expired(): boolean { return this.isExpired; }
  get registration(): Registration | null { return this.reg ? { ...this.reg } : null; }

  async register(opts: RegisterOptions): Promise<Registration> {
    const cut = (s: string) => { const c = [...s]; return c.length > FIELD_MAX_CHARS ? c.slice(0, FIELD_MAX_CHARS).join("") : s; };
    const body: Record<string, unknown> = {
      name: opts.name ?? (opts.reclaimToken ? opts.previousId : undefined),
      runtime: opts.runtime, agent_label: cut(opts.agentLabel), machine: cut(opts.machine),
      inbound: opts.inbound, permissions: opts.permissions, reclaim_token: opts.reclaimToken,
    };
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    const r = await this.http("POST", "/v1/remote-sessions", this.accountToken, body);
    this.reg = {
      remoteSessionId: r.remote_session_id, sessionId: r.session_id, participantId: r.participant_id,
      participantToken: r.participant_token, reclaimToken: r.reclaim_token,
    };
    this.isExpired = false;
    // Broker seq is per participant and restarts at 1 for a new session.
    this.lastAckedSeq = 0;
    this.persistNow();
    return { ...this.reg };
  }

  /**
   * Open the events WebSocket and keep it open (reconnect with backoff, staying inside the broker's
   * offline grace). Never rejects (a host process must not see an unhandled rejection); resolves with
   * "connected" at the first successful connection, or earlier with "expired" (the session is gone
   * before the first open; `expired` is set and onExpired(reason) fired), "closed" (close()/end()) or
   * "superseded" (another connect()). Duplicate deliveries (same
   * message_id, e.g. a replay after reconnect) are suppressed; each event is acked after its handler returns.
   */
  connect(
    onMessage: (msg: InboundMessage) => void | Promise<void>,
    onPermissionAnswer: (answer: PermissionAnswer) => void | Promise<void>,
    handlers: ConnectHandlers = {},
  ): Promise<ConnectOutcome> {
    this.need();
    this.stop("superseded");
    this.closed = false;
    const gen = ++this.gen;
    return new Promise<ConnectOutcome>((resolve) => {
      let first = true;
      this.abortPending = (o) => { if (first) { first = false; resolve(o); } };
      let disconnectedAt = Date.now();
      let attempt = 0;
      let refusals = 0;
      let online = false;

      const expire = (reason: ExpiredReason) => {
        if (this.closed || gen !== this.gen) return;
        this.isExpired = true;
        this.stop("expired");
        handlers.onExpired?.(reason);
      };
      const dropped = () => {
        if (this.closed || gen !== this.gen) return;
        if (online) { online = false; disconnectedAt = Date.now(); handlers.onState?.("reconnecting"); }
        const elapsed = Date.now() - disconnectedAt;
        if (elapsed >= this.rc.graceMs) return expire("grace_expired");
        const delay = Math.min(this.rc.baseMs * 2 ** attempt++, this.rc.maxMs);
        this.retryTimer = setTimeout(open, Math.min(delay, Math.max(0, this.rc.graceMs - elapsed)));
      };
      const open = () => {
        this.retryTimer = null;
        if (this.closed || gen !== this.gen) return;
        const cur = this.need();
        const url = `${this.base.replace(/^http/, "ws")}/v1/sessions/${encodeURIComponent(cur.sessionId)}` +
          `/participants/me/events?token=${encodeURIComponent(cur.participantToken)}` +
          (this.lastAckedSeq > 0 ? `&last_acked_seq=${this.lastAckedSeq}` : "");
        const ws = new WebSocket(url);
        this.ws = ws;
        let settled = false;
        let hb: ReturnType<typeof setInterval> | null = null;
        let pongTimer: ReturnType<typeof setTimeout> | null = null;
        let alive = true;
        const finish = (fatal: ExpiredReason | null) => {
          if (settled) return;
          settled = true;
          if (hb) clearInterval(hb);
          if (pongTimer) clearTimeout(pongTimer);
          if (this.hbTimer === hb) this.hbTimer = null;
          if (this.ws === ws) this.ws = null;
          if (fatal) expire(fatal); else dropped();
        };
        ws.on("open", () => {
          if (this.closed || this.ws !== ws) return ws.terminate();
          attempt = 0; refusals = 0; online = true;
          handlers.onState?.("online");
          hb = setInterval(() => {
            if (!alive) return;
            alive = false;
            try { ws.ping(); } catch { /* socket closing */ }
            pongTimer = setTimeout(() => { if (!alive) ws.terminate(); }, this.rc.pongTimeoutMs);
          }, this.rc.pingMs);
          this.hbTimer = hb;
          ws.on("pong", () => { alive = true; if (pongTimer) clearTimeout(pongTimer); });
          if (first) { first = false; resolve("connected"); }
        });
        ws.on("message", (data) => { void this.onFrame(ws, String(data), onMessage, onPermissionAnswer, handlers); });
        ws.on("unexpected-response", (_req, res) => {
          res.resume();
          // The broker refuses the upgrade with 403 for a revoked/unknown token or a gone session
          // (it never rate-limits a valid participant token). A few consecutive refusals are final;
          // the small tolerance rides out a proxy glitch.
          if (res.statusCode === 401) { finish("token_revoked"); ws.terminate(); return; } // the token itself is refused: final at once
          const refused = res.statusCode === 403 || res.statusCode === 404;
          finish(
            refused && ++refusals >= REFUSALS_BEFORE_EXPIRY ? (res.statusCode === 404 ? "not_found" : "refused") : null,
          );
          ws.terminate();
        });
        ws.on("error", () => { /* followed by close; unexpected-response handled above */ });
        ws.on("close", (code, reason) => finish(closeFatal(code, String(reason ?? ""))));
      };
      open();
    });
  }

  /** Stop the WebSocket and any reconnect timer. Does not end the remote session. */
  close(): void { this.stop("closed"); }

  private stop(outcome: ConnectOutcome): void {
    this.closed = true;
    this.gen++;
    this.abortPending?.(outcome);
    this.abortPending = null;
    if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const ws = this.ws;
    this.ws = null;
    ws?.terminate();
  }

  /** Queue transcript entries (batched, at most one POST per interval). Resolves when posted. */
  postTranscript(entries: TranscriptEntry[]): Promise<void> {
    this.need();
    return this.batcher.add(entries);
  }

  /** Peer message to another remote session of the same account. `to` may carry a leading `@`. */
  async send(to: string, text: string): Promise<{ message_id: string }> {
    const reg = this.need();
    const target = to.replace(/^@/, "");
    if (!RSID_RE.test(target)) {
      throw new RemoteError("remote_session_id_invalid", 400, `not a valid remote session id: ${JSON.stringify(to.slice(0, 40))}`);
    }
    return this.http("POST", `/v1/remote-sessions/${target}/messages`, reg.participantToken, {
      text, from: reg.remoteSessionId,
    });
  }

  async askPermission(req: PermissionRequest): Promise<void> {
    await this.asPlugin("POST", (id) => `/v1/remote-sessions/${id}/permissions`, {
      request_id: req.request_id, tool: req.tool, summary: req.summary,
    });
  }

  /** The user answered at the terminal. A 409 `permission_answered` means the Cockpit was first. */
  async answerPermission(requestId: string, decision: "allow" | "deny", source: "terminal"): Promise<void> {
    await this.asPlugin(
      "POST", (id) => `/v1/remote-sessions/${id}/permissions/${encodeURIComponent(requestId)}/answer`,
      { decision, source },
    );
  }

  /** Flush the transcript, end the remote session at the broker and stop the connection. */
  async end(): Promise<void> {
    const reg = this.reg;
    try { await this.batcher.flush(); } catch { /* best effort */ }
    this.close();
    if (!reg) return;
    try {
      await this.http("DELETE", `/v1/remote-sessions/${reg.remoteSessionId}`, reg.participantToken);
    } catch (e) {
      if (!(e instanceof RemoteError && e.code === "remote_session_not_found")) throw e;
    }
  }

  // ---- internals ----

  private need(): Registration {
    if (!this.reg) throw new Error("not registered: call register() first");
    return this.reg;
  }

  private persistNow(): void {
    if (this.reg && this.persist) {
      this.persist({ remote_session_id: this.reg.remoteSessionId, reclaim_token: this.reg.reclaimToken });
    }
  }

  private asPlugin(method: string, path: (rsid: string) => string, body?: unknown): Promise<any> {
    const reg = this.need();
    return this.http(method, path(reg.remoteSessionId), reg.participantToken, body);
  }

  private async onFrame(
    ws: WebSocket, raw: string,
    onMessage: (m: InboundMessage) => void | Promise<void>,
    onAnswer: (a: PermissionAnswer) => void | Promise<void>,
    handlers: ConnectHandlers,
  ): Promise<void> {
    let frame: { name?: string; payload?: any; seq?: number };
    try { frame = JSON.parse(raw); } catch { return; }
    const p = frame.payload ?? {};
    try {
      if (frame.name === "remote.message" && typeof p.message_id === "string") {
        if (!this.seen.has(p.message_id)) {
          this.seen.add(p.message_id);
          if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value as string);
          await onMessage(p as InboundMessage);
        }
      } else if (frame.name === "remote.sent" && typeof p.message_id === "string" && typeof p.to === "string") {
        if (!this.seen.has(`sent:${p.message_id}`)) {
          this.seen.add(`sent:${p.message_id}`);
          if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value as string);
          await handlers.onSent?.({
            message_id: p.message_id, to: p.to, text: typeof p.text === "string" ? p.text : "",
            ...(typeof p.to_label === "string" ? { to_label: p.to_label } : {}),
          });
        }
      } else if (frame.name === "remote.permission_answer") {
        await onAnswer({ request_id: p.request_id, decision: p.decision });
      } else if (frame.name === "remote.renamed" && typeof p.remote_session_id === "string" && this.reg) {
        this.reg.remoteSessionId = p.remote_session_id;
        this.persistNow();
      }
    } catch (e) {
      handlers.onError?.(e);
    }
    if (typeof frame.seq === "number") {
      if (frame.seq > this.lastAckedSeq) this.lastAckedSeq = frame.seq;
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ack: frame.seq }));
    }
  }

  private async http(method: string, path: string, token: string, body?: unknown): Promise<any> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (e) {
      const timedOut = (e as Error)?.name === "TimeoutError";
      throw new RemoteError("network_error", 0, timedOut
        ? `the broker did not answer within ${this.requestTimeoutMs} ms`
        : `cannot reach the broker: ${(e as Error).message}`);
    }
    let text: string;
    try { text = await res.text(); } catch (e) {
      throw new RemoteError("network_error", 0, `the broker's answer could not be read: ${(e as Error).message}`);
    }
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    if (!res.ok) {
      const err = json?.error;
      throw new RemoteError(
        typeof err?.code === "string" ? err.code : `http_${res.status}`, res.status,
        typeof err?.message === "string" ? err.message : `broker answered ${res.status}`,
      );
    }
    return json;
  }
}
