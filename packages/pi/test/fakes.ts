import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteError, type ConnectHandlers, type InboundMessage, type PermissionAnswer, type PersistedState } from "@sessionweave/remote-core";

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
  nextRsid: string | null = null;
  sendError: RemoteError | null = null;
  answerError: RemoteError | null = null;
  askError: Error | null = null;
  askGate: Promise<void> | null = null; // askPermission waits for this
  failUserMessage = 0; // number of upcoming sendUserMessage calls that throw
  onMessage!: (m: InboundMessage) => void | Promise<void>;
  onAnswer!: (a: PermissionAnswer) => void | Promise<void>;
  handlers!: ConnectHandlers;
  connectOutcome: "connected" | "expired" = "connected";
  constructor(opts: any) { this.opts = opts; }
  get remoteSessionId() { return this.rsid; }
  async register(o: any) {
    this.registered.push(o);
    if (this.nextRsid) this.rsid = this.nextRsid;
    this.opts.persist?.({ remote_session_id: this.rsid, reclaim_token: "rt-1" } as PersistedState);
    return { remoteSessionId: this.rsid, sessionId: "s", participantId: "p", participantToken: "t", reclaimToken: "rt-1" };
  }
  async connect(m: any, a: any, h: ConnectHandlers) {
    this.onMessage = m; this.onAnswer = a; this.handlers = h;
    return this.connectOutcome;
  }
  async postTranscript(e: any[]) { this.transcript.push(...e); }
  async send(to: string, text: string) {
    if (this.sendError) throw this.sendError;
    this.sent.push({ to, text });
    return { message_id: "m1" };
  }
  async askPermission(r: any) { this.asked.push(r); if (this.askGate) await this.askGate; if (this.askError) throw this.askError; }
  async answerPermission(id: string, decision: string, source: string) {
    if (this.answerError) throw this.answerError;
    this.answered.push({ id, decision, source });
  }
  async end() { this.ended++; }
  close() { this.closed++; }
}

export type Handler = (e: any, ctx: any) => any;
export class FakePi {
  handlers = new Map<string, Handler[]>();
  tools = new Map<string, any>();
  commands = new Map<string, any>();
  userMessages: { content: any; options: any }[] = [];
  customMessages: { message: any; options: any }[] = [];
  on(ev: string, h: Handler) { (this.handlers.get(ev) ?? this.handlers.set(ev, []).get(ev)!).push(h); return () => {}; }
  registerTool(t: any) { this.tools.set(t.name, t); }
  registerCommand(n: string, o: any) { this.commands.set(n, o); }
  failUserMessage = 0;
  asyncFail = false;
  sendUserMessage(content: any, options?: any): any {
    this.userMessages.push({ content, options });
    if (this.failUserMessage > 0) {
      this.failUserMessage--;
      if (this.asyncFail) return Promise.reject(new Error("Agent is already processing"));
      throw new Error("Agent is already processing");
    }
  }
  sendMessage(message: any, options?: any) { this.customMessages.push({ message, options }); }
  async emit(ev: string, e: any, ctx: any) {
    let last: any;
    for (const h of this.handlers.get(ev) ?? []) { const r = await h(e, ctx); if (r !== undefined) last = r; }
    return last;
  }
}

export function fakeCtx(over: Record<string, any> = {}) {
  const notes: { m: string; t?: string }[] = [];
  const ctx: any = {
    hasUI: true, mode: "tui", cwd: "/work/proj", idle: true,
    isIdle() { return ctx.idle; },
    notes,
    confirmCalls: [] as { title: string; message: string; signal?: AbortSignal; resolve: (v: boolean) => void }[],
    ui: {
      notify: (m: string, t?: string) => notes.push({ m, t }),
      confirm: (title: string, message: string, opts?: { signal?: AbortSignal }) => new Promise<boolean>((resolve) => {
        ctx.confirmCalls.push({ title, message, signal: opts?.signal, resolve });
        opts?.signal?.addEventListener("abort", () => resolve(false));
      }),
    },
    sessionManager: { getSessionId: () => "sess-1" },
    ...over,
  };
  return ctx;
}

export function setup(over: { ctx?: Record<string, any>; permissionTimeoutMs?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), "swpi-"));
  const pi = new FakePi();
  const clients: FakeClient[] = [];
  const ctx = fakeCtx(over.ctx);
  return { pi, ctx, clients, home, deps: {
    createClient: (o: any) => { const c = new FakeClient(o); clients.push(c); return c as any; },
    loadConfig: () => ({ brokerUrl: "http://b", accountToken: "tok" }),
    stateOpts: { home },
    hostname: () => "box",
    permissionTimeoutMs: over.permissionTimeoutMs ?? 50,
    cockpitAnswerWaitMs: 50,
  } };
}

export const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
