import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteError, type ConnectHandlers, type InboundMessage, type PermissionAnswer, type PersistedState } from "@sessionweave/remote-core";

const RSIDS = ["rs-aaaa", "rs-bbbb", "rs-cccc"];

export class FakeClient {
  opts: any;
  registered: any[] = [];
  transcript: any[] = [];
  sent: { to: string; text: string }[] = [];
  asked: any[] = [];
  answered: { id: string; decision: string; source: string }[] = [];
  ended = 0;
  closed = 0;
  rsid: string;
  nextRsid: string | null = null;
  sendError: RemoteError | null = null;
  answerError: RemoteError | null = null;
  askError: Error | null = null;
  askGate: Promise<void> | null = null;
  onMessage!: (m: InboundMessage) => void | Promise<void>;
  onAnswer!: (a: PermissionAnswer) => void | Promise<void>;
  handlers!: ConnectHandlers;
  connectOutcome: "connected" | "expired" = "connected";
  constructor(opts: any, index = 0) { this.opts = opts; this.rsid = RSIDS[index % RSIDS.length]!; }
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

/** A fake opencode v2 plugin context. Records everything the plugin does with it. */
export function fakeOpencode() {
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const hooks = new Map<string, ((e: any) => any)[]>();
  const prompts: any[] = [];
  const synthetics: any[] = [];
  const replies: any[] = [];
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  let aborted = false;
  const f = {
    promptFail: 0, // upcoming session.prompt calls that reject
    syntheticFail: 0,
    replyError: null as Error | null,
    subscribeOptions: null as any,
    commands, tools, hooks, prompts, synthetics, replies,
    ctx: {
      location: { directory: "/work/proj", project: { id: "p", directory: "/work/proj" } },
      options: {},
      command: { transform: async (cb: any) => { cb({ add: (d: any) => commands.set(d.name, d) }); return { dispose: async () => {} }; } },
      tool: { transform: async (cb: any) => { cb({ add: (t: any) => tools.set(t.name, t) }); return { dispose: async () => {} }; } },
      session: {
        prompt: async (i: any) => { prompts.push(i); if (f.promptFail > 0) { f.promptFail--; throw new Error("session busy"); } return { id: "i1" }; },
        synthetic: async (i: any) => { synthetics.push(i); if (f.syntheticFail > 0) { f.syntheticFail--; throw new Error("nope"); } return { id: "i2" }; },
        hook: async (name: string, cb: any) => { (hooks.get(name) ?? hooks.set(name, []).get(name)!).push(cb); return { dispose: async () => {} }; },
      },
      permission: { reply: async (i: any) => { replies.push(i); if (f.replyError) throw f.replyError; } },
      event: {
        subscribe: (o: any) => {
          f.subscribeOptions = o;
          o?.signal?.addEventListener("abort", () => { aborted = true; wake?.(); });
          return { [Symbol.asyncIterator]() { return { async next() {
            for (;;) {
              if (aborted) return { done: true as const, value: undefined };
              if (queue.length) return { done: false as const, value: queue.shift() };
              await new Promise<void>((r) => { wake = r; });
            }
          } }; } };
        },
      },
    } as any,
    emit(type: string, data: any) { queue.push({ type, data }); wake?.(); },
    async runHook(name: string, input: any) { for (const h of hooks.get(name) ?? []) await h(input); return input; },
  };
  return f;
}

export function setup() {
  const home = mkdtempSync(join(tmpdir(), "swoc-"));
  const oc = fakeOpencode();
  const clients: FakeClient[] = [];
  const deps = {
    createClient: (o: any) => { const c = new FakeClient(o, clients.length); clients.push(c); return c as any; },
    loadConfig: () => ({ brokerUrl: "http://b", accountToken: "tok" }),
    stateOpts: { home },
    hostname: () => "box",
    cockpitAnswerWaitMs: 50,
    resumeWaitMs: 40,
  };
  return { oc, clients, home, deps };
}

export const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
