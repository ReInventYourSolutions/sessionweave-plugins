import { chmodSync, rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";

/** Hook processes talk to the channel server (which owns the broker connection) over a private unix socket. */
export type HookRequest =
  | { op: "session_start"; session_id: string; source?: string }
  | { op: "prompt"; session_id: string; prompt: string }
  | {
    op: "mirror"; session_id: string; entries: { role: "user" | "assistant" | "tool" | "note"; text: string }[];
    /** PostToolUse: the tool that just ran (lets the server infer a terminal permission answer). */
    tool?: { name: string; input?: unknown; failed?: boolean };
    /** Stop: the turn is over, so no permission dialog of it is still open. */
    turn_end?: boolean;
  };
/** `notice`: something the user should see once at their next prompt (shown by the hook as a system message). */
export type HookReply = { action: "pass"; notice?: string } | { action: "block"; reason: string };

const MAX_BYTES = 2_000_000;

export interface IpcServer { close(): Promise<void>; server: Server }

export async function startIpcServer(
  path: string, handler: (req: HookRequest) => Promise<HookReply>,
  opts: { /** Create the socket's directory (0700); called before listening and again after an ENOENT. */ ensureDir?: () => void } = {},
): Promise<IpcServer> {
  const mk = () => createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("error", () => { /* the hook went away */ });
    sock.on("data", (d: string) => {
      buf += d;
      if (buf.length > MAX_BYTES) { sock.destroy(); return; }
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = "";
      void (async () => {
        let reply: HookReply = { action: "pass" };
        try { reply = await handler(JSON.parse(line) as HookRequest); } catch { /* never block the prompt on our own error */ }
        sock.end(JSON.stringify(reply) + "\n");
      })();
    });
  });
  const listen = (server: Server) => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
  let server = mk();
  opts.ensureDir?.();
  try { await listen(server); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EADDRINUSE" && opts.ensureDir) {
      // ENOENT (or EACCES, as some sandboxes report it): the directory vanished between creating it and listening, or
      // was never created. Create it again and try once more.
      opts.ensureDir();
      server = mk();
      await listen(server);
      chmodSync(path, 0o600);
      return { server, close: () => new Promise<void>((resolve) => { server.close(() => resolve()); rmSync(path, { force: true }); }) };
    }
    if (code !== "EADDRINUSE") throw e;
    // A leftover file from a crashed process, or a live peer: only a dead one may be replaced.
    if (await ipcCall(path, { op: "mirror", session_id: "", entries: [] }, 500) !== null) throw e;
    rmSync(path, { force: true });
    server = mk();
    await listen(server);
  }
  chmodSync(path, 0o600);
  return {
    server,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); rmSync(path, { force: true }); }),
  };
}

/**
 * `startIpcServer`, retried: a first run (or a deleted directory) must not leave the hooks without a server for the
 * whole life of the process. Resolves with null after the attempts are used up (logged), never rejects.
 */
export async function startIpcServerWithRetry(
  path: string, handler: (req: HookRequest) => Promise<HookReply>,
  opts: { attempts?: number; delayMs?: number; ensureDir?: () => void; log?: (m: string) => void } = {},
): Promise<IpcServer | null> {
  const attempts = opts.attempts ?? 10;
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try { return await startIpcServer(path, handler, { ensureDir: opts.ensureDir }); }
    catch (e) { last = e; }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, opts.delayMs ?? 3000));
  }
  opts.log?.(`hook socket unavailable: ${(last as Error)?.message ?? String(last)}`);
  return null;
}

/** One request, one reply. Null when nobody answers in time (no server, hung, bad reply). */
export function ipcCall(path: string, req: HookRequest, timeoutMs: number): Promise<HookReply | null> {
  return new Promise((resolve) => {
    let done = false;
    let buf = "";
    const sock = connect(path);
    const finish = (r: HookReply | null) => { if (done) return; done = true; clearTimeout(t); sock.destroy(); resolve(r); };
    const t = setTimeout(() => finish(null), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
    sock.on("data", (d: string) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const v = JSON.parse(buf.slice(0, nl));
        finish(
          v?.action === "block" && typeof v.reason === "string" ? { action: "block", reason: v.reason }
            : typeof v?.notice === "string" ? { action: "pass", notice: v.notice } : { action: "pass" },
        );
      } catch { finish(null); }
    });
    sock.on("error", () => finish(null));
    sock.on("close", () => finish(null));
  });
}
