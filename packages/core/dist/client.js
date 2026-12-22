import WebSocket from "ws";
import { TranscriptBatcher } from "./transcript.js";
/** An error from the broker (or the network), carrying the broker's error code. Never contains tokens. */
export class RemoteError extends Error {
    code;
    status;
    constructor(code, status, message) {
        super(message);
        this.name = "RemoteError";
        this.code = code;
        this.status = status;
    }
}
const NEW_LINE = "Get a new line from the Cockpit → Remote sessions → Connect an agent, then run the command again.";
const TOKEN_TEXT = "this machine's SessionWeave token was revoked or expired. " + NEW_LINE;
const DISABLED_TEXT = "your SessionWeave account is disabled. Ask an administrator to enable it, then run the command again.";
/** One text for a remote session the broker ended because of its token or account; null for any other reason. */
export function stoppedText(reason) {
    if (reason === "token_revoked" || reason === "token_expired")
        return `Remote control stopped: ${TOKEN_TEXT}`;
    if (reason === "account_disabled")
        return `Remote control stopped: ${DISABLED_TEXT}`;
    return null;
}
/** The broker's address for a message to the user: scheme, host and port only (never a path, credentials or token). */
function shownAddress(url) {
    try {
        return new URL(url ?? "").origin;
    }
    catch {
        return "the configured address";
    }
}
/**
 * One text for a register call that failed for a reason the user can act on: the token or account (401), a broker too old to
 * have remote sessions (a plain 404 with no error code), or a broker that cannot be reached (named by address). Null otherwise.
 */
export function startFailureText(e, brokerUrl) {
    if (!(e instanceof RemoteError))
        return null;
    if (e.code === "remote_session_account_disabled")
        return `Remote control could not start: ${DISABLED_TEXT}`;
    if (e.status === 401 || e.code === "remote_session_token_revoked" || e.code === "remote_session_token_expired")
        return `Remote control could not start: ${TOKEN_TEXT}`;
    if (e.status === 404 && e.code === "http_404") {
        return "Remote control could not start: this broker does not support remote sessions (it needs SessionWeave broker 0.40.0 or later). Ask whoever runs it to update it.";
    }
    if (e.code === "network_error") {
        return `Remote control could not start: the broker at ${shownAddress(brokerUrl)} cannot be reached (${e.status === 0 && /did not answer/.test(e.message) ? "no answer in time" : "connection failed"}). Check the address in ~/.sessionweave/remote/config.json and that the broker is running.`;
    }
    return null;
}
const CLOSE_REASONS = {
    remote_session_token_revoked: "token_revoked", remote_session_token_expired: "token_expired",
    remote_session_account_disabled: "account_disabled",
};
/** A clean close whose reason starts with `remote_session_` is the broker ending the session on purpose: final. */
function closeFatal(code, reason) {
    const known = FATAL_CLOSE.get(code);
    if (known)
        return known;
    if (reason.startsWith("remote_session_"))
        return CLOSE_REASONS[reason] ?? "removed";
    return null;
}
const RSID_RE = /^rs-[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
// The broker only closes with 4410 after accept; the others are kept defensively.
const FATAL_CLOSE = new Map([[4401, "refused"], [4403, "refused"], [4404, "not_found"], [4410, "removed"]]);
const SEEN_MAX = 1000;
const FIELD_MAX_CHARS = 80; // the broker refuses longer agent_label / machine values
const REFUSALS_BEFORE_EXPIRY = 3;
export class RemoteClient {
    base;
    accountToken;
    requestTimeoutMs;
    persist;
    rc;
    reg = null;
    batcher;
    ws = null;
    closed = true;
    lastAckedSeq = 0;
    seen = new Set();
    retryTimer = null;
    hbTimer = null;
    gen = 0;
    abortPending = null;
    isExpired = false;
    constructor(opts) {
        this.base = opts.brokerUrl.replace(/\/+$/, "");
        this.accountToken = opts.accountToken;
        this.persist = opts.persist;
        this.requestTimeoutMs = opts.requestTimeoutMs ?? 15_000;
        this.rc = { baseMs: 500, maxMs: 10_000, graceMs: 120_000, pingMs: 30_000, pongTimeoutMs: 10_000, ...opts.reconnect };
        this.batcher = new TranscriptBatcher((entries) => this.asPlugin("POST", (id) => `/v1/remote-sessions/${id}/transcript`, { entries }).then(() => undefined), opts.transcriptIntervalMs ?? 500);
    }
    /** The current remote session ID (follows renames); null before register. */
    get remoteSessionId() { return this.reg && !this.isExpired ? this.reg.remoteSessionId : null; }
    /** True once connect() reported expiry (the broker freed the id). register() with the reclaim token clears it. */
    get expired() { return this.isExpired; }
    get registration() { return this.reg ? { ...this.reg } : null; }
    async register(opts) {
        const cut = (s) => { const c = [...s]; return c.length > FIELD_MAX_CHARS ? c.slice(0, FIELD_MAX_CHARS).join("") : s; };
        const body = {
            name: opts.name ?? (opts.reclaimToken ? opts.previousId : undefined),
            runtime: opts.runtime, agent_label: cut(opts.agentLabel), machine: cut(opts.machine),
            inbound: opts.inbound, permissions: opts.permissions, reclaim_token: opts.reclaimToken,
        };
        for (const k of Object.keys(body))
            if (body[k] === undefined)
                delete body[k];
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
    connect(onMessage, onPermissionAnswer, handlers = {}) {
        this.need();
        this.stop("superseded");
        this.closed = false;
        const gen = ++this.gen;
        return new Promise((resolve) => {
            let first = true;
            this.abortPending = (o) => { if (first) {
                first = false;
                resolve(o);
            } };
            let disconnectedAt = Date.now();
            let attempt = 0;
            let refusals = 0;
            let online = false;
            const expire = (reason) => {
                if (this.closed || gen !== this.gen)
                    return;
                this.isExpired = true;
                this.stop("expired");
                handlers.onExpired?.(reason);
            };
            const dropped = () => {
                if (this.closed || gen !== this.gen)
                    return;
                if (online) {
                    online = false;
                    disconnectedAt = Date.now();
                    handlers.onState?.("reconnecting");
                }
                const elapsed = Date.now() - disconnectedAt;
                if (elapsed >= this.rc.graceMs)
                    return expire("grace_expired");
                const delay = Math.min(this.rc.baseMs * 2 ** attempt++, this.rc.maxMs);
                this.retryTimer = setTimeout(open, Math.min(delay, Math.max(0, this.rc.graceMs - elapsed)));
            };
            const open = () => {
                this.retryTimer = null;
                if (this.closed || gen !== this.gen)
                    return;
                const cur = this.need();
                const url = `${this.base.replace(/^http/, "ws")}/v1/sessions/${encodeURIComponent(cur.sessionId)}` +
                    `/participants/me/events?token=${encodeURIComponent(cur.participantToken)}` +
                    (this.lastAckedSeq > 0 ? `&last_acked_seq=${this.lastAckedSeq}` : "");
                const ws = new WebSocket(url);
                this.ws = ws;
                let settled = false;
                let hb = null;
                let pongTimer = null;
                let alive = true;
                const finish = (fatal) => {
                    if (settled)
                        return;
                    settled = true;
                    if (hb)
                        clearInterval(hb);
                    if (pongTimer)
                        clearTimeout(pongTimer);
                    if (this.hbTimer === hb)
                        this.hbTimer = null;
                    if (this.ws === ws)
                        this.ws = null;
                    if (fatal)
                        expire(fatal);
                    else
                        dropped();
                };
                ws.on("open", () => {
                    if (this.closed || this.ws !== ws)
                        return ws.terminate();
                    attempt = 0;
                    refusals = 0;
                    online = true;
                    handlers.onState?.("online");
                    hb = setInterval(() => {
                        if (!alive)
                            return;
                        alive = false;
                        try {
                            ws.ping();
                        }
                        catch { /* socket closing */ }
                        pongTimer = setTimeout(() => { if (!alive)
                            ws.terminate(); }, this.rc.pongTimeoutMs);
                    }, this.rc.pingMs);
                    this.hbTimer = hb;
                    ws.on("pong", () => { alive = true; if (pongTimer)
                        clearTimeout(pongTimer); });
                    if (first) {
                        first = false;
                        resolve("connected");
                    }
                });
                ws.on("message", (data) => { void this.onFrame(ws, String(data), onMessage, onPermissionAnswer, handlers); });
                ws.on("unexpected-response", (_req, res) => {
                    res.resume();
                    // The broker refuses the upgrade with 403 for a revoked/unknown token or a gone session
                    // (it never rate-limits a valid participant token). A few consecutive refusals are final;
                    // the small tolerance rides out a proxy glitch.
                    if (res.statusCode === 401) {
                        finish("token_revoked");
                        ws.terminate();
                        return;
                    } // the token itself is refused: final at once
                    const refused = res.statusCode === 403 || res.statusCode === 404;
                    finish(refused && ++refusals >= REFUSALS_BEFORE_EXPIRY ? (res.statusCode === 404 ? "not_found" : "refused") : null);
                    ws.terminate();
                });
                ws.on("error", () => { });
                ws.on("close", (code, reason) => finish(closeFatal(code, String(reason ?? ""))));
            };
            open();
        });
    }
    /** Stop the WebSocket and any reconnect timer. Does not end the remote session. */
    close() { this.stop("closed"); }
    stop(outcome) {
        this.closed = true;
        this.gen++;
        this.abortPending?.(outcome);
        this.abortPending = null;
        if (this.hbTimer) {
            clearInterval(this.hbTimer);
            this.hbTimer = null;
        }
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        const ws = this.ws;
        this.ws = null;
        ws?.terminate();
    }
    /** Queue transcript entries (batched, at most one POST per interval). Resolves when posted. */
    postTranscript(entries) {
        this.need();
        return this.batcher.add(entries);
    }
    /** Peer message to another remote session of the same account. `to` may carry a leading `@`. */
    async send(to, text) {
        const reg = this.need();
        const target = to.replace(/^@/, "");
        if (!RSID_RE.test(target)) {
            throw new RemoteError("remote_session_id_invalid", 400, `not a valid remote session id: ${JSON.stringify(to.slice(0, 40))}`);
        }
        return this.http("POST", `/v1/remote-sessions/${target}/messages`, reg.participantToken, {
            text, from: reg.remoteSessionId,
        });
    }
    async askPermission(req) {
        await this.asPlugin("POST", (id) => `/v1/remote-sessions/${id}/permissions`, {
            request_id: req.request_id, tool: req.tool, summary: req.summary,
        });
    }
    /** The user answered at the terminal. A 409 `permission_answered` means the Cockpit was first. */
    async answerPermission(requestId, decision, source) {
        await this.asPlugin("POST", (id) => `/v1/remote-sessions/${id}/permissions/${encodeURIComponent(requestId)}/answer`, { decision, source });
    }
    /** Flush the transcript, end the remote session at the broker and stop the connection. */
    async end() {
        const reg = this.reg;
        try {
            await this.batcher.flush();
        }
        catch { /* best effort */ }
        this.close();
        if (!reg)
            return;
        try {
            await this.http("DELETE", `/v1/remote-sessions/${reg.remoteSessionId}`, reg.participantToken);
        }
        catch (e) {
            if (!(e instanceof RemoteError && e.code === "remote_session_not_found"))
                throw e;
        }
    }
    // ---- internals ----
    need() {
        if (!this.reg)
            throw new Error("not registered: call register() first");
        return this.reg;
    }
    persistNow() {
        if (this.reg && this.persist) {
            this.persist({ remote_session_id: this.reg.remoteSessionId, reclaim_token: this.reg.reclaimToken });
        }
    }
    asPlugin(method, path, body) {
        const reg = this.need();
        return this.http(method, path(reg.remoteSessionId), reg.participantToken, body);
    }
    async onFrame(ws, raw, onMessage, onAnswer, handlers) {
        let frame;
        try {
            frame = JSON.parse(raw);
        }
        catch {
            return;
        }
        const p = frame.payload ?? {};
        try {
            if (frame.name === "remote.message" && typeof p.message_id === "string") {
                if (!this.seen.has(p.message_id)) {
                    this.seen.add(p.message_id);
                    if (this.seen.size > SEEN_MAX)
                        this.seen.delete(this.seen.values().next().value);
                    await onMessage(p);
                }
            }
            else if (frame.name === "remote.sent" && typeof p.message_id === "string" && typeof p.to === "string") {
                if (!this.seen.has(`sent:${p.message_id}`)) {
                    this.seen.add(`sent:${p.message_id}`);
                    if (this.seen.size > SEEN_MAX)
                        this.seen.delete(this.seen.values().next().value);
                    await handlers.onSent?.({
                        message_id: p.message_id, to: p.to, text: typeof p.text === "string" ? p.text : "",
                        ...(typeof p.to_label === "string" ? { to_label: p.to_label } : {}),
                    });
                }
            }
            else if (frame.name === "remote.permission_answer") {
                await onAnswer({ request_id: p.request_id, decision: p.decision });
            }
            else if (frame.name === "remote.renamed" && typeof p.remote_session_id === "string" && this.reg) {
                this.reg.remoteSessionId = p.remote_session_id;
                this.persistNow();
            }
        }
        catch (e) {
            handlers.onError?.(e);
        }
        if (typeof frame.seq === "number") {
            if (frame.seq > this.lastAckedSeq)
                this.lastAckedSeq = frame.seq;
            if (ws.readyState === WebSocket.OPEN)
                ws.send(JSON.stringify({ ack: frame.seq }));
        }
    }
    async http(method, path, token, body) {
        let res;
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
        }
        catch (e) {
            const timedOut = e?.name === "TimeoutError";
            throw new RemoteError("network_error", 0, timedOut
                ? `the broker did not answer within ${this.requestTimeoutMs} ms`
                : `cannot reach the broker: ${e.message}`);
        }
        let text;
        try {
            text = await res.text();
        }
        catch (e) {
            throw new RemoteError("network_error", 0, `the broker's answer could not be read: ${e.message}`);
        }
        let json;
        try {
            json = text ? JSON.parse(text) : undefined;
        }
        catch {
            json = undefined;
        }
        if (!res.ok) {
            const err = json?.error;
            throw new RemoteError(typeof err?.code === "string" ? err.code : `http_${res.status}`, res.status, typeof err?.message === "string" ? err.message : `broker answered ${res.status}`);
        }
        return json;
    }
}
