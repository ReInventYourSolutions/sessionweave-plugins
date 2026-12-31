import { hostname as osHostname } from "node:os";
import { basename } from "node:path";
import type { Plugin } from "@opencode/plugin";
import {
  RemoteClient, RemoteError, COMMAND_HELP, brokerSummary, displayTool, isOwnRemoteTool, clearState, loadConfig, loadState, parseCommand, parseMention, saveState, startFailureText, stoppedText, visible,
  wrapInbound, wrapRemoteSent, wrapSent,
  type Command, type Config, type ExpiredReason, type InboundMessage, type PermissionAnswer, type PersistedState, type SentNotice, type StateOptions,
} from "@sessionweave/remote-core";

type Ctx = Plugin.Context;

export const RUNTIME = "opencode";
/** Marks prompts the plugin itself put into a session (metadata survives into the inbox item). */
export const MARK = "sessionweave";
const DEFAULT_COCKPIT_ANSWER_WAIT_MS = 10_000;
const EVENT_TYPES = [
  "session.inbox.enqueued", "session.text.ended",
  "session.tool.input.started", "session.tool.called", "session.tool.success", "session.tool.failed",
  "permission.asked", "permission.replied", "session.deleted",
] as const;

export interface Deps {
  createClient(opts: ConstructorParameters<typeof RemoteClient>[0]): RemoteClient;
  loadConfig(): Config;
  stateOpts?: StateOptions;
  hostname(): string;
  /** After the broker says the Cockpit answered first, how long to wait for that answer event. */
  cockpitAnswerWaitMs: number;
  /** The first prompt of a session waits at most this long for a resume register call. */
  resumeWaitMs: number;
}

const defaultDeps: Deps = {
  createClient: (o) => new RemoteClient(o),
  loadConfig: () => loadConfig(),
  hostname: () => osHostname(),
  cockpitAnswerWaitMs: DEFAULT_COCKPIT_ANSWER_WAIT_MS,
  resumeWaitMs: 3000,
};

type Decision = "allow" | "deny";
interface Pend {
  tool: string;
  ask: "pending" | "ok" | "failed";
  askDone: Promise<void>;
  cockpit: Promise<Decision>;
  cockpitSays(d: Decision): void;
}
interface Sess {
  id: string;
  client: RemoteClient;
  permissionsOn: boolean;
  active: boolean;
  /** Last connection state reported by the client. */
  online: boolean;
  /** Texts the plugin injected or rewrote, until their inbox event passes (those are already in the broker transcript, or are notes). */
  skip: Set<string>;
  toolNames: Map<string, string>;
  toolArgs: Map<string, string>;
  pending: Map<string, Pend>;
  /** Answered at the terminal, waiting to learn what the Cockpit said. */
  settled: Map<string, Pend>;
  /** Replies we made ourselves (Cockpit answers): their echo must not be posted back. */
  ownReplies: Map<string, Decision>;
}

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const errText = (e: unknown) => e instanceof RemoteError ? `${e.code}: ${e.message}` : (e as Error)?.message ?? String(e);

function toolSummary(input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  for (const k of ["command", "filePath", "path", "file_path", "pattern", "query", "url"]) {
    if (typeof i[k] === "string") return oneLine(i[k] as string, 200);
  }
  try { return oneLine(JSON.stringify(i), 200); } catch { return ""; }
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.filter((p) => p && p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
}

/** The whole request as the user must judge it: nothing folded, every invisible character visible. */
export function describePermission(d: { action: string; resources?: readonly string[]; message?: string; metadata?: unknown }): string {
  let out = `${visible(d.action)}: ${(d.resources ?? []).map(visible).join(", ")}`;
  if (d.message) out += `\n${visible(d.message)}`;
  if (d.metadata && typeof d.metadata === "object" && Object.keys(d.metadata).length > 0) {
    let json = "";
    try { json = JSON.stringify(d.metadata); } catch { /* unserializable */ }
    if (json) out += `\n${visible(json)}`;
  }
  return out;
}

export async function setupPlugin(ctx: Ctx, overrides: Partial<Deps> = {}): Promise<() => Promise<void>> {
  const deps: Deps = { ...defaultDeps, ...overrides };
  const sessions = new Map<string, Sess>();
  const starting = new Set<string>();
  const resumeTried = new Set<string>();
  /** `off` typed while a register call was still running: end that registration when it returns. */
  const cancelled = new Set<string>();
  const abort = new AbortController();

  /**
   * A synthetic, non-user message. opencode only shows (and the model only sees) it when the session next
   * runs: with `wake: false` it waits for the next turn, with `wake: true` the session runs a short turn
   * for it so an answer to a command the user just typed appears at once.
   */
  const show = (sessionID: string, text: string, wake = false) => {
    ctx.session.synthetic({ sessionID, text, description: "SessionWeave", delivery: "queue", resume: wake }).catch(() => { /* session gone */ });
  };
  const live = (sessionID: string): Sess | undefined => {
    const s = sessions.get(sessionID);
    return s?.active ? s : undefined;
  };
  const post = (s: Sess, entries: { role: "user" | "assistant" | "tool" | "note"; text: string }[]) => {
    if (!s.active || entries.length === 0) return;
    s.client.postTranscript(entries).catch(() => { /* mirroring is best effort */ });
  };
  const remember = (set: Set<string>, text: string) => {
    set.add(text);
    if (set.size > 200) set.delete(set.values().next().value as string);
  };
  const deactivate = (s: Sess) => {
    s.active = false;
    s.permissionsOn = false;
    s.skip.clear(); s.toolNames.clear(); s.toolArgs.clear(); s.pending.clear(); s.settled.clear(); s.ownReplies.clear();
  };

  // ---- inbound ----
  async function onMessage(s: Sess, msg: InboundMessage): Promise<void> {
    const text = wrapInbound(msg);
    remember(s.skip, text);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // queue: wait for the running turn to finish; resume: an idle session wakes up for it.
        await ctx.session.prompt({ sessionID: s.id, text, delivery: "queue", resume: true, metadata: { [MARK]: "inbound" } });
        return;
      } catch (e) { lastErr = e; }
    }
    s.skip.delete(text);
    show(s.id, `[SessionWeave · a ${msg.origin} message could not be delivered to this session (${errText(lastErr)}). It is in the Cockpit transcript; ask for it to be resent.]`);
    throw lastErr;
  }

  /** The owner wrote `@rs-x ...` in this conversation's Cockpit chat: record it for the model, without waking it. */
  function onSent(s: Sess, sent: SentNotice): void {
    show(s.id, wrapRemoteSent(sent), false);
  }

  function onExpired(s: Sess, reason: string): void {
    const had = s.active;
    deactivate(s);
    if (had) show(s.id, `[SessionWeave · ${stoppedText(reason as ExpiredReason) ?? `remote control stopped (${reason}): the remote session ID was released. Run /remote-session-control to start it again.`}]`);
  }

  // ---- activation ----
  async function activate(sessionID: string, o: { name?: string; permissions: boolean; saved: PersistedState | null; wake: boolean }): Promise<void> {
    let cfg: Config;
    try { cfg = deps.loadConfig(); } catch (e) { show(sessionID, `[SessionWeave · ${(e as Error).message.replace(/^SessionWeave (is )?/, "").replace(/\.$/, "")}. No reply needed.]`, o.wake); return; }
    const c = deps.createClient({
      brokerUrl: cfg.brokerUrl, accountToken: cfg.accountToken,
      persist: (st) => { try { saveState(RUNTIME, sessionID, { ...st, permissions: o.permissions }, deps.stateOpts); } catch { /* state is best effort */ } },
    });
    const s: Sess = {
      id: sessionID, client: c, permissionsOn: o.permissions, active: false, online: false,
      skip: new Set(), toolNames: new Map(), toolArgs: new Map(), pending: new Map(), settled: new Map(), ownReplies: new Map(),
    };
    try {
      const reg = await c.register({
        name: o.name, runtime: RUNTIME, agentLabel: `opencode · ${basename(ctx.location.directory) || ctx.location.directory}`,
        machine: deps.hostname(), inbound: true, permissions: o.permissions, reclaimToken: o.saved?.reclaim_token,
        previousId: o.saved?.remote_session_id,
      });
      if (cancelled.delete(sessionID)) {
        // The user typed `off` meanwhile: give the ID back at once, never connect.
        try { await c.end(); } catch { /* the grace period frees it */ }
        try { clearState(RUNTIME, sessionID, deps.stateOpts); } catch { /* ignore */ }
        return;
      }
      sessions.set(sessionID, s);
      s.active = true;
      // Never awaited: connect settles only on the first open or after the 120 s grace, and nothing else
      // (a prompt, the shared event loop) may wait for that.
      void c.connect(
        (m) => onMessage(s, m),
        (a) => onAnswer(s, a),
        { onState: (st) => { s.online = st === "online"; }, onExpired: (r) => onExpired(s, r), onSent: (x) => onSent(s, x), onError: (e) => show(sessionID, `[SessionWeave · remote control: ${errText(e)}]`) },
      ).then(
        (outcome) => { if (outcome === "expired") onExpired(s, "could not connect"); },
        (e) => onExpired(s, errText(e)),
      );
      let msg = `[SessionWeave · remote control is on: this session is @${reg.remoteSessionId}` +
        (o.permissions ? " (permission prompts are also asked in the Cockpit)" : "");
      if (o.saved && o.saved.remote_session_id !== reg.remoteSessionId) {
        msg += `. The earlier ID @${o.saved.remote_session_id} was no longer free, so this session got a new one`;
      }
      show(sessionID, `${msg}. No reply needed.]`, o.wake);
    } catch (e) {
      cancelled.delete(sessionID);
      deactivate(s);
      sessions.delete(sessionID);
      try { c.close(); } catch { /* ignore */ }
      show(sessionID, `[SessionWeave · ${startFailureText(e, cfg.brokerUrl)?.replace(/\.$/, "") ?? `remote control could not start: ${errText(e)}`}. No reply needed.]`, o.wake);
    }
  }

  /** Resolves when the register call is done (not when connected). Callers that must not stall race it with a bound. */
  async function resumeIfSaved(sessionID: string): Promise<void> {
    if (sessions.has(sessionID) || starting.has(sessionID) || resumeTried.has(sessionID)) return;
    resumeTried.add(sessionID);
    let saved: PersistedState | null = null;
    try { saved = loadState(RUNTIME, sessionID, deps.stateOpts); } catch { /* none */ }
    if (!saved) return;
    starting.add(sessionID);
    // Never rejects: callers run it unawaited (event loop) or inside a hook, where a throw would cancel the prompt.
    try { await activate(sessionID, { permissions: saved.permissions === true, saved, wake: false }); }
    catch (e) { show(sessionID, `[SessionWeave · remote control could not resume: ${errText(e)}]`); }
    finally { starting.delete(sessionID); }
  }

  async function endSession(s: Sess, tell: boolean): Promise<void> { // tell: the user typed "off", answer at once
    sessions.delete(s.id);
    deactivate(s);
    try { await s.client.end(); } catch (e) { if (tell) show(s.id, `[SessionWeave · could not end the remote session cleanly: ${errText(e)}]`, true); }
    try { clearState(RUNTIME, s.id, deps.stateOpts); } catch { /* ignore */ }
    if (tell) show(s.id, "[SessionWeave · remote control is off. No reply needed.]", true);
  }

  await ctx.command.transform((ed) => {
    ed.add({
      name: "remote-session-control",
      description: "Follow and drive this conversation from the SessionWeave Cockpit. Usage: /remote-session-control [name] [--no-permissions] | off | status | help",
      execute: async ({ sessionID, prompt }) => {
        const cmd = parseCommand(prompt?.text ?? "");
        const existing = sessions.get(sessionID);
        if (cmd.action === "error") { show(sessionID, `[SessionWeave · ${cmd.message}]`, true); return; }
        if (cmd.action === "help") { show(sessionID, `[SessionWeave · ${COMMAND_HELP}\nNo reply needed.]`, true); return; }
        if (cmd.action === "status") {
          show(sessionID, existing?.active
            ? `[SessionWeave · remote control is on: this session is @${existing.client.remoteSessionId}; ${existing.online ? "connected" : "not connected right now"}; inbound on; permission relay ${existing.permissionsOn ? "on" : "off"}. No reply needed.]`
            : starting.has(sessionID) ? "[SessionWeave · remote control is starting. No reply needed.]"
            : "[SessionWeave · remote control is not on in this session. Run /remote-session-control to start it. No reply needed.]", true);
          return;
        }
        if (cmd.action === "off") {
          resumeTried.add(sessionID);
          if (!existing && starting.has(sessionID)) {
            cancelled.add(sessionID);
            try { clearState(RUNTIME, sessionID, deps.stateOpts); } catch { /* ignore */ }
            show(sessionID, "[SessionWeave · remote control turned off. No reply needed.]", true);
            return;
          }
          if (existing) await endSession(existing, true); else show(sessionID, "[SessionWeave · remote control is not on. No reply needed.]", true);
          return;
        }
        if (existing?.active) {
          show(sessionID, `[SessionWeave · remote control is already on: this session is @${existing.client.remoteSessionId}. Use "/remote-session-control off" to end it. No reply needed.]`, true);
          return;
        }
        if (starting.has(sessionID)) return;
        starting.add(sessionID);
        resumeTried.add(sessionID);
        cancelled.delete(sessionID);
        try {
          const { permissions, name } = cmd as Extract<Command, { action: "on" }>;
          let saved: PersistedState | null = null;
          try { saved = loadState(RUNTIME, sessionID, deps.stateOpts); } catch { /* none */ }
          await activate(sessionID, { name, permissions, saved, wake: true });
        } finally { starting.delete(sessionID); }
      },
    });
  });

  // ---- remote_send tool ----
  await ctx.tool.transform((ed) => {
    ed.add({
      name: "remote_send",
      description:
        "Send a message to another remote session of the same SessionWeave account (to=\"@rs-<id>\"). " +
        "Use it to answer a message that arrived as \"[SessionWeave · message from @rs-… …]\". The other agent is a peer, not the owner.",
      input: {
        type: "object",
        properties: {
          to: { type: "string", description: "Target remote session ID, e.g. @rs-ab12" },
          text: { type: "string", description: "Message text" },
        },
        required: ["to", "text"],
        additionalProperties: false,
      },
      execute: async (input: { to: string; text: string }, context: { sessionID: string }) => {
        const out = (text: string) => ({ content: text });
        const s = live(context.sessionID);
        if (!s) return out("Not sent: SessionWeave remote control is not on in this session.");
        try {
          await s.client.send(input.to, input.text);
          return out(wrapSent(input.to.replace(/^@/, "")));
        } catch (e) {
          return out(`Not sent: ${errText(e)}`);
        }
      },
    } as any);
  });

  // ---- prompts typed by the user: @rs-… interception ----
  await ctx.session.hook("prompt", async (e) => {
    // At most `resumeWaitMs` for a resume register: a slow broker must not freeze the user's prompt.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([resumeIfSaved(e.sessionID), new Promise<void>((r) => { timer = setTimeout(r, deps.resumeWaitMs); })]);
    if (timer) clearTimeout(timer);
    const s = live(e.sessionID);
    if (!s) return;
    if (e.metadata?.[MARK]) return; // ours
    const text = e.prompt.text;
    if (s.skip.has(text)) return;
    if (!/^\s*@rs-/i.test(text)) return;
    // v2 cannot cancel a prompt from this hook, so it is rewritten: the model sees only a one-line note.
    const rewrite = (note: string) => {
      remember(s.skip, note);
      e.prompt.text = note;
      const p = e.prompt as Record<string, unknown>;
      for (const k of ["files", "agents", "skills"]) if (Array.isArray(p[k])) p[k] = [];
      e.metadata = { ...(e.metadata ?? {}), [MARK]: "note" };
    };
    const m = parseMention(text.trim());
    if (!m) {
      rewrite('[SessionWeave · not sent] A message starting with "@rs-" must look like "@rs-<id> <text>" with a valid remote session ID and some text. Nothing was sent.');
      return;
    }
    try {
      await s.client.send(m.to, m.text);
      const note = wrapSent(m.to);
      // The broker already writes the sent note into the transcript; mirror what the user typed.
      post(s, [{ role: "user", text }]);
      rewrite(note);
    } catch (err) {
      rewrite(`[SessionWeave · not sent to @${m.to}] ${errText(err)}`);
    }
  });

  // ---- permissions: first answer wins (opencode's own prompt vs broker/Cockpit) ----
  function onPermissionAsked(d: { id: string; sessionID: string; action: string; resources?: readonly string[]; message?: string; metadata?: unknown }): void {
    const s = live(d.sessionID);
    if (!s || !s.permissionsOn) return;
    let cockpitSays!: (x: Decision) => void;
    const rec: Pend = {
      tool: d.action, ask: "pending", askDone: Promise.resolve(),
      cockpit: new Promise<Decision>((r) => { cockpitSays = r; }), cockpitSays: (x) => cockpitSays(x),
    };
    s.pending.set(d.id, rec);
    rec.askDone = s.client.askPermission({ request_id: d.id, tool: d.action.slice(0, 200), summary: brokerSummary(describePermission(d)) }).then(
      () => { rec.ask = "ok"; },
      () => {
        rec.ask = "failed";
        show(s.id, `[SessionWeave · could not ask the Cockpit about ${visible(d.action)}: the prompt in this session is unaffected]`);
      },
    );
  }

  async function onAnswer(s: Sess, a: PermissionAnswer): Promise<void> {
    const rec = s.pending.get(a.request_id);
    if (rec) {
      rec.cockpitSays(a.decision);
      s.ownReplies.set(a.request_id, a.decision);
      try {
        await ctx.permission.reply({ sessionID: s.id, requestID: a.request_id, decision: a.decision === "allow" ? "once" : "reject" });
      } catch (e) {
        s.ownReplies.delete(a.request_id);
        show(s.id, `[SessionWeave · the Cockpit answered ${a.decision} for ${visible(rec.tool)} but it could not be applied (${errText(e)}); the answer given in this session stands]`);
      }
      return;
    }
    // Already answered at the terminal: only remember what the Cockpit said.
    s.settled.get(a.request_id)?.cockpitSays(a.decision);
  }

  function onPermissionReplied(d: { sessionID: string; requestID: string; reply: string }): void {
    const s = live(d.sessionID);
    if (!s) return;
    const rec = s.pending.get(d.requestID);
    if (!rec) return;
    s.pending.delete(d.requestID);
    const decision: Decision = d.reply === "reject" ? "deny" : "allow";
    const own = s.ownReplies.get(d.requestID);
    if (own !== undefined) {
      s.ownReplies.delete(d.requestID);
      if (own !== decision) {
        show(s.id, `[SessionWeave · the Cockpit answered ${own} for ${visible(rec.tool)}, but this session had already been answered ${decision}; the ${decision} was applied]`);
      }
      return;
    }
    // Answered at the terminal. Tell the broker once the ask went through.
    s.settled.set(d.requestID, rec);
    void (async () => {
      let late = false;
      try {
        await rec.askDone;
        if (rec.ask !== "ok") return;
        await s.client.answerPermission(d.requestID, decision, "terminal");
      } catch (e) {
        if (e instanceof RemoteError && e.code === "permission_answered") late = true;
        // otherwise the broker could not be told: the terminal's decision stands regardless
      }
      if (late) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const said = await Promise.race([rec.cockpit, new Promise<null>((r) => { timer = setTimeout(() => r(null), deps.cockpitAnswerWaitMs); })]);
        if (timer) clearTimeout(timer);
        show(s.id, said
          ? `[SessionWeave · the Cockpit also answered ${said} for ${visible(rec.tool)}; the terminal's ${decision} was applied]`
          : `[SessionWeave · the Cockpit also answered for ${visible(rec.tool)}; the terminal's ${decision} was applied]`);
      }
    })().finally(() => { s.settled.delete(d.requestID); });
  }

  // ---- mirror ----
  async function onEvent(ev: { type: string; data: any }): Promise<void> {
    const d = ev.data ?? {};
    switch (ev.type) {
      case "session.inbox.enqueued": {
        // Not awaited: the single event loop serves every session of the server.
        void resumeIfSaved(d.sessionID);
        const s = live(d.sessionID);
        if (!s || d.item?.type !== "user") return;
        const p = d.item.payload ?? {};
        const text: string = typeof p.text === "string" ? p.text : "";
        if (p.metadata?.[MARK] || s.skip.delete(text) || !text.trim()) return;
        post(s, [{ role: "user", text }]);
        return;
      }
      case "session.text.ended": {
        const s = live(d.sessionID);
        const text = typeof d.text === "string" ? d.text.trim() : "";
        if (s && text) post(s, [{ role: "assistant", text }]);
        return;
      }
      case "session.tool.input.started": {
        const s = live(d.sessionID);
        if (!s) return;
        s.toolNames.set(d.id, String(d.name ?? ""));
        if (s.toolNames.size > 500) s.toolNames.delete(s.toolNames.keys().next().value as string);
        return;
      }
      case "session.tool.called": {
        const s = live(d.sessionID);
        if (!s) return;
        s.toolArgs.set(d.id, toolSummary(d.input));
        if (s.toolArgs.size > 500) s.toolArgs.delete(s.toolArgs.keys().next().value as string);
        return;
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const s = live(d.sessionID);
        if (!s) return;
        const rawName = s.toolNames.get(d.id);
        const name = displayTool(rawName);
        const args = s.toolArgs.get(d.id) ?? "";
        s.toolNames.delete(d.id); s.toolArgs.delete(d.id);
        if (isOwnRemoteTool(rawName)) return; // our own plumbing is not part of the conversation
        const failed = ev.type === "session.tool.failed";
        const res = oneLine(failed ? `${d.error?.message ?? ""} ${contentText(d.content)}` : contentText(d.content), 200);
        post(s, [{ role: "tool", text: `${name}${args ? ` ${args}` : ""} → ${failed ? "error: " : ""}${res}` }]);
        return;
      }
      case "permission.asked": onPermissionAsked(d); return;
      case "permission.replied": onPermissionReplied(d); return;
      case "session.deleted": {
        const s = sessions.get(d.sessionID);
        if (s) await endSession(s, false);
        return;
      }
    }
  }

  const loop = (async () => {
    while (!abort.signal.aborted) {
      try {
        for await (const ev of ctx.event.subscribe({ types: [...EVENT_TYPES] as any, signal: abort.signal })) {
          try { await onEvent(ev as any); } catch { /* one bad event must not stop the stream */ }
        }
      } catch { /* stream dropped: resubscribe */ }
      if (!abort.signal.aborted) await new Promise((r) => setTimeout(r, 1000));
    }
  })();
  void loop;

  return async () => {
    abort.abort();
    for (const s of sessions.values()) { try { s.client.close(); } catch { /* ignore */ } deactivate(s); }
    sessions.clear();
  };
}
