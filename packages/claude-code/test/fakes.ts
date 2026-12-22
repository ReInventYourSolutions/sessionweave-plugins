import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { RemoteError, type ConnectHandlers, type InboundMessage, type PermissionAnswer, type PersistedState } from "@sessionweave/remote-core";
import { createChannel, type ChannelDeps } from "../src/channel.ts";
import type { CurrentSession } from "../src/paths.ts";

export class FakeClient {
  opts: any;
  registered: any[] = [];
  transcript: any[] = [];
  sent: { to: string; text: string }[] = [];
  asked: any[] = [];
  answered: { id: string; decision: string; source: string }[] = [];
  ended = 0;
  closed = 0;
  rsid = "rs-aaaa";
  sendError: RemoteError | null = null;
  askError: Error | null = null;
  answerError: Error | null = null;
  registerError: Error | null = null;
  onMessage!: (m: InboundMessage) => void | Promise<void>;
  onAnswer!: (a: PermissionAnswer) => void | Promise<void>;
  handlers!: ConnectHandlers;
  constructor(opts: any) { this.opts = opts; }
  get remoteSessionId() { return this.rsid; }
  async register(o: any) {
    this.registered.push(o);
    if (this.registerError) throw this.registerError;
    this.opts.persist?.({ remote_session_id: this.rsid, reclaim_token: "rt-1" } as PersistedState);
    return { remoteSessionId: this.rsid, sessionId: "s", participantId: "p", participantToken: "t", reclaimToken: "rt-1" };
  }
  async connect(m: any, a: any, h: ConnectHandlers) { this.onMessage = m; this.onAnswer = a; this.handlers = h; return "connected" as const; }
  async postTranscript(e: any[]) { this.transcript.push(...e); }
  async send(to: string, text: string) {
    if (this.sendError) throw this.sendError;
    this.sent.push({ to, text });
    return { message_id: "m1" };
  }
  async askPermission(r: any) { this.asked.push(r); if (this.askError) throw this.askError; }
  async answerPermission(id: string, decision: string, source: string) { if (this.answerError) throw this.answerError; this.answered.push({ id, decision, source }); }
  async end() { this.ended++; }
  close() { this.closed++; }
}

export const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

const ChannelNote = z.object({ method: z.literal("notifications/claude/channel"), params: z.object({ content: z.string(), meta: z.record(z.string()).optional() }) });
const PermNote = z.object({ method: z.literal("notifications/claude/channel/permission"), params: z.object({ request_id: z.string(), behavior: z.string() }) });

export interface Opts {
  channels?: boolean;
  current?: Partial<CurrentSession> | null;
  nonce?: number;
  now?: () => number;
  /** Text of the Claude Code transcript file (null = unreadable); a function is read on every check. */
  transcript?: string | null | (() => string | null);
  lossGraceMs?: number;
  busyStaleMs?: number;
  loadConfig?: () => { brokerUrl: string; accountToken: string };
}

export async function setup(o: Opts = {}) {
  const home = mkdtempSync(join(tmpdir(), "swcc-"));
  const clients: FakeClient[] = [];
  const logs: string[] = [];
  let current: CurrentSession | null = o.current === null ? null
    : { session_id: "sess-1", transcript_path: "/t.jsonl", cwd: "/work/proj", source: "startup", claude_pid: 4242, ...o.current };
  const deps: ChannelDeps = {
    paths: { home },
    claudePid: 4242,
    createClient: (opts: any) => { const c = new FakeClient(opts); clients.push(c); return c as any; },
    loadConfig: () => ({ brokerUrl: "http://b", accountToken: "tok" }),
    hostname: () => "box",
    channelsActive: () => o.channels ?? true,
    readCurrent: () => current,
    sessionWaitMs: 50,
    log: (m) => logs.push(m),
    denyGraceMs: 20,
    ...(o.now ? { now: o.now } : {}),
    ...(o.loadConfig ? { loadConfig: o.loadConfig } : {}),
    ...(o.transcript !== undefined ? { readTranscript: () => (typeof o.transcript === "function" ? o.transcript() : o.transcript ?? null) } : {}),
    lossGraceMs: o.lossGraceMs ?? 30,
    ...(o.busyStaleMs ? { busyStaleMs: o.busyStaleMs } : {}),
  };
  const ch = createChannel(deps);
  const client = new Client({ name: "claude-code-fake", version: "0" }, { capabilities: {} });
  const pushed: { content: string; meta?: Record<string, string> }[] = [];
  const verdicts: { request_id: string; behavior: string }[] = [];
  client.setNotificationHandler(ChannelNote, (n) => { pushed.push(n.params); });
  client.setNotificationHandler(PermNote, (n) => { verdicts.push(n.params); });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([ch.server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { text: (r.content as any[]).map((c) => c.text).join("\n"), isError: r.isError === true };
  };
  return {
    ch, client, clients, home, logs, pushed, verdicts, call, deps,
    setCurrent: (c: CurrentSession | null) => { current = c; },
  };
}
