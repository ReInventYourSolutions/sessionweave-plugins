import { type TranscriptEntry } from "./transcript.ts";
import type { PersistedState } from "./state.ts";
export type Runtime = "claude" | "opencode" | "pi";
/** An error from the broker (or the network), carrying the broker's error code. Never contains tokens. */
export declare class RemoteError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string, status: number, message: string);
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
export interface SentNotice {
    message_id: string;
    to: string;
    to_label?: string;
    text: string;
}
export interface PermissionAnswer {
    request_id: string;
    decision: "allow" | "deny";
}
export interface PermissionRequest {
    request_id: string;
    tool: string;
    summary: string;
}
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
export type ExpiredReason = "grace_expired" | "not_found" | "refused" | "removed" | "token_revoked" | "token_expired" | "account_disabled";
/** One text for a remote session the broker ended because of its token or account; null for any other reason. */
export declare function stoppedText(reason: ExpiredReason): string | null;
/**
 * One text for a register call that failed for a reason the user can act on: the token or account (401), a broker too old to
 * have remote sessions (a plain 404 with no error code), or a broker that cannot be reached (named by address). Null otherwise.
 */
export declare function startFailureText(e: unknown, brokerUrl?: string): string | null;
export interface ReconnectOptions {
    baseMs?: number;
    maxMs?: number;
    graceMs?: number;
    /** Ping interval (default 30 s) and pong deadline (default 10 s); a missed pong is treated as a drop. */
    pingMs?: number;
    pongTimeoutMs?: number;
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
export declare class RemoteClient {
    private readonly base;
    private readonly accountToken;
    private readonly requestTimeoutMs;
    private readonly persist?;
    private readonly rc;
    private reg;
    private readonly batcher;
    private ws;
    private closed;
    private lastAckedSeq;
    private seen;
    private retryTimer;
    private hbTimer;
    private gen;
    private abortPending;
    private isExpired;
    constructor(opts: RemoteClientOptions);
    /** The current remote session ID (follows renames); null before register. */
    get remoteSessionId(): string | null;
    /** True once connect() reported expiry (the broker freed the id). register() with the reclaim token clears it. */
    get expired(): boolean;
    get registration(): Registration | null;
    register(opts: RegisterOptions): Promise<Registration>;
    /**
     * Open the events WebSocket and keep it open (reconnect with backoff, staying inside the broker's
     * offline grace). Never rejects (a host process must not see an unhandled rejection); resolves with
     * "connected" at the first successful connection, or earlier with "expired" (the session is gone
     * before the first open; `expired` is set and onExpired(reason) fired), "closed" (close()/end()) or
     * "superseded" (another connect()). Duplicate deliveries (same
     * message_id, e.g. a replay after reconnect) are suppressed; each event is acked after its handler returns.
     */
    connect(onMessage: (msg: InboundMessage) => void | Promise<void>, onPermissionAnswer: (answer: PermissionAnswer) => void | Promise<void>, handlers?: ConnectHandlers): Promise<ConnectOutcome>;
    /** Stop the WebSocket and any reconnect timer. Does not end the remote session. */
    close(): void;
    private stop;
    /** Queue transcript entries (batched, at most one POST per interval). Resolves when posted. */
    postTranscript(entries: TranscriptEntry[]): Promise<void>;
    /** Peer message to another remote session of the same account. `to` may carry a leading `@`. */
    send(to: string, text: string): Promise<{
        message_id: string;
    }>;
    askPermission(req: PermissionRequest): Promise<void>;
    /** The user answered at the terminal. A 409 `permission_answered` means the Cockpit was first. */
    answerPermission(requestId: string, decision: "allow" | "deny", source: "terminal"): Promise<void>;
    /** Flush the transcript, end the remote session at the broker and stop the connection. */
    end(): Promise<void>;
    private need;
    private persistNow;
    private asPlugin;
    private onFrame;
    private http;
}
