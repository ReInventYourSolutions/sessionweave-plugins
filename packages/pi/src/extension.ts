import { randomUUID } from "node:crypto";
import { hostname as osHostname } from "node:os";
import { basename } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  RemoteClient, RemoteError, clearState, loadConfig, loadState, parseMention, saveState,
  wrapCockpit, wrapPeer, wrapSent,
  type Config, type InboundMessage, type PermissionAnswer, type PersistedState, type StateOptions,
} from "@sessionweave/remote-core";
import { Type } from "typebox";

const RUNTIME = "pi";
const CUSTOM_TYPE = "sessionweave";
/**
 * pi has no built-in approval prompts, so the gate is gate-by-default: while remote control is on with
 * permissions, EVERY tool call needs approval except these. The read-only built-ins cannot change the
 * machine; `remote_send` only reaches remote sessions of the same account and fails closed (gating it
 * would block replies to peers). MCP tools, other extensions' tools and new built-ins stay gated.
 */
export const UNGATED_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls", "remote_send"]);
/** The broker rejects summaries over 2000 characters; stay below with room for the marker. */
const SUMMARY_CAP = 1900;
const SUMMARY_HEAD = 1200;
const SUMMARY_TAIL = 600;
const DEFAULT_PERMISSION_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_COCKPIT_ANSWER_WAIT_MS = 10_000;

export interface Deps {
  createClient(opts: ConstructorParameters<typeof RemoteClient>[0]): RemoteClient;
  loadConfig(): Config;
  stateOpts?: StateOptions;
  hostname(): string;
  /** Without a UI (print mode) a pending permission is denied after this long. Default 10 min. */
  permissionTimeoutMs: number;
  /** After the broker says the Cockpit answered first, how long to wait for that answer event. */
  cockpitAnswerWaitMs: number;
}

const defaultDeps: Deps = {
  createClient: (o) => new RemoteClient(o),
  loadConfig: () => loadConfig(),
  hostname: () => osHostname(),
  permissionTimeoutMs: DEFAULT_PERMISSION_TIMEOUT_MS,
  cockpitAnswerWaitMs: DEFAULT_COCKPIT_ANSWER_WAIT_MS,
};

type Decision = "allow" | "deny";
interface Pending { resolve(decision: Decision): void; hasUI: boolean }

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function toolSummary(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  for (const k of ["command", "path", "file_path", "pattern", "query"]) {
    if (typeof i[k] === "string") return oneLine(i[k] as string, 200);
  }
  try { return oneLine(JSON.stringify(i), 200); } catch { return name; }
}

const INVISIBLE = /[\p{C}\p{Default_Ignorable_Code_Point}\p{Bidi_Control}]/u;
const ANY_SEPARATOR = /\p{Z}/u; // Zs, Zl (U+2028), Zp (U+2029)
const MARK = /\p{M}/u;
/** At most this many combining marks stay raw after a base character; more could overlay or hide text. */
const MAX_MARKS = 2;
const FILLERS = new Set([0x3164, 0xffa0, 0x115f, 0x1160, 0x2800]);
const esc = (c: number) =>
  c < 0x100 ? `\\x${c.toString(16).padStart(2, "0")}` : c > 0xffff ? `\\u{${c.toString(16)}}` : `\\u${c.toString(16).padStart(4, "0")}`;

/**
 * Lossless, unambiguous rendering: a real newline is shown as ⏎, a literal ⏎ as \u23ce, a backslash as
 * \\, and every control / format / bidi / default-ignorable / unassigned code point, every non-ASCII
 * space and the blank-looking fillers as \xNN, \uNNNN or \u{...}. Never folds whitespace.
 */
export function visible(text: string): string {
  let out = "";
  let marks = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    const isMark = MARK.test(ch);
    marks = isMark ? marks + 1 : 0;
    if (ch === "\n") out += "⏎";
    else if (ch === "\\") out += "\\\\";
    else if (c === 0x23ce) out += "\\u23ce";
    else if (INVISIBLE.test(ch) || (c !== 0x20 && ANY_SEPARATOR.test(ch)) || FILLERS.has(c) || (isMark && marks > MAX_MARKS)) out += esc(c);
    else out += ch;
  }
  return out;
}

/** The whole call, for the terminal dialog: nothing truncated, nothing folded. */
export function describeCall(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  const path = typeof i.path === "string" ? i.path : typeof i.file_path === "string" ? i.file_path : undefined;
  if (typeof i.command === "string" && (name === "bash" || name === "powershell")) return `${name}: ${visible(i.command)}`;
  if (name === "write" && path !== undefined && typeof i.content === "string") {
    return `write ${visible(path)} (${[...i.content].length} chars)\n${visible(i.content)}`;
  }
  if (name === "edit" && path !== undefined && Array.isArray(i.edits)) {
    const diff = (i.edits as { oldText?: unknown; newText?: unknown }[])
      .map((e) => `- ${visible(String(e?.oldText ?? ""))}\n+ ${visible(String(e?.newText ?? ""))}`).join("\n");
    return `edit ${visible(path)} (${i.edits.length} edit${i.edits.length === 1 ? "" : "s"})\n${diff}`;
  }
  let json: string;
  try { json = JSON.stringify(i); } catch { json = "[unserializable input]"; }
  return `${visible(name)}: ${visible(json ?? "")}`;
}

/** What the broker gets: the whole text when short, else head + explicit marker + tail, so the end of a long command is always visible. */
export function brokerSummary(full: string): string {
  const chars = [...full];
  if (chars.length <= SUMMARY_CAP) return full;
  const omitted = chars.length - SUMMARY_HEAD - SUMMARY_TAIL;
  return `${chars.slice(0, SUMMARY_HEAD).join("")}[… ${omitted} characters omitted — see the terminal …]${chars.slice(chars.length - SUMMARY_TAIL).join("")}`;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p) => p && p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
}

const errText = (e: unknown) => e instanceof RemoteError ? `${e.code}: ${e.message}` : (e as Error)?.message ?? String(e);

export function createExtension(pi: ExtensionAPI, overrides: Partial<Deps> = {}): void {
  const deps: Deps = { ...defaultDeps, ...overrides };
  let client: RemoteClient | null = null;
  let active = false;
  let starting = false;
  let permissionsOn = false;
  let convId = "";
  let lastCtx: ExtensionContext | null = null;
  let toolRegistered = false;
  const injected = new Set<string>();
  const toolArgs = new Map<string, string>();
  const pending = new Map<string, Pending>();

  const notify = (ctx: ExtensionContext | null, msg: string, type: "info" | "warning" | "error" = "info") => {
    const c = ctx ?? lastCtx;
    try {
      // Print mode has no UI to show a notification on: stderr keeps it from being silent.
      if (c && !c.hasUI) console.error(`[SessionWeave] ${msg}`);
      else c?.ui.notify(msg, type);
    } catch { /* ui gone */ }
  };
  const post = (entries: { role: "user" | "assistant" | "tool" | "note"; text: string }[]) => {
    if (!active || !client || entries.length === 0) return;
    client.postTranscript(entries).catch(() => { /* mirroring is best effort */ });
  };
  const show = (text: string) => {
    // Shown in the conversation, never starts a turn.
    try { pi.sendMessage({ customType: CUSTOM_TYPE, content: text, display: true, details: undefined }, { triggerTurn: false }); } catch { /* shutting down */ }
  };
  const deactivate = () => {
    active = false;
    permissionsOn = false;
    injected.clear();
    toolArgs.clear();
  };

  // ---- inbound ----
  async function onMessage(msg: InboundMessage): Promise<void> {
    const text = msg.origin === "peer"
      ? wrapPeer({ from_rsid: msg.from_rsid ?? "unknown", from_label: msg.from_label, text: msg.text })
      : wrapCockpit(msg.text);
    injected.add(text);
    if (injected.size > 200) injected.delete(injected.values().next().value as string);
    // Always followUp: pi ignores deliverAs while idle, and when a run starts in the idle window a
    // bare call would throw and the message would be lost after the broker counted it delivered.
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await pi.sendUserMessage(text, { deliverAs: "followUp" });
        return;
      } catch (e) { lastErr = e; }
    }
    injected.delete(text);
    notify(null, `SessionWeave: a ${msg.origin} message could not be delivered to pi (${errText(lastErr)}). It is in the Cockpit transcript; ask for it to be resent.`, "error");
    throw lastErr;
  }

  function onAnswer(a: PermissionAnswer): void {
    pending.get(a.request_id)?.resolve(a.decision);
  }

  function onExpired(reason: string): void {
    const hadActive = active;
    deactivate();
    for (const p of pending.values()) if (!p.hasUI) p.resolve("deny");
    if (hadActive) {
      notify(null, `SessionWeave remote control stopped (${reason}): the remote session ID was released. Run /remote-session-control to start it again.`, "warning");
    }
  }

  // ---- activation ----
  async function activate(ctx: ExtensionContext, o: { name?: string; permissions: boolean; saved: PersistedState | null; auto: boolean }): Promise<void> {
    let cfg: Config;
    try { cfg = deps.loadConfig(); } catch (e) { notify(ctx, (e as Error).message, "error"); return; }
    convId = ctx.sessionManager.getSessionId();
    const c = deps.createClient({
      brokerUrl: cfg.brokerUrl, accountToken: cfg.accountToken,
      persist: (s) => { try { saveState(RUNTIME, convId, s, deps.stateOpts); } catch { /* state is best effort */ } },
    });
    try {
      const reg = await c.register({
        name: o.name, runtime: RUNTIME, agentLabel: `pi · ${basename(ctx.cwd) || ctx.cwd}`, machine: deps.hostname(),
        inbound: true, permissions: o.permissions, reclaimToken: o.saved?.reclaim_token,
      });
      client = c;
      permissionsOn = o.permissions;
      active = true;
      const outcome = await c.connect(onMessage, onAnswer, {
        onExpired,
        onError: (e) => notify(null, `SessionWeave remote control: ${errText(e)}`, "warning"),
      });
      if (outcome === "expired") { onExpired("could not connect"); return; }
      registerSendTool();
      let msg = `SessionWeave remote control is on: this session is @${reg.remoteSessionId}` +
        (o.permissions ? " (bash/write/edit ask for approval here and in the Cockpit)." : ".");
      if (o.saved && o.saved.remote_session_id !== reg.remoteSessionId) {
        msg += ` The earlier ID @${o.saved.remote_session_id} was no longer free, so this session got a new one.`;
      }
      notify(ctx, msg);
    } catch (e) {
      deactivate();
      client = null;
      notify(ctx, `SessionWeave remote control could not start: ${errText(e)}`, "error");
    }
  }

  async function deactivateAndEnd(ctx: ExtensionContext): Promise<void> {
    const c = client;
    deactivate();
    client = null;
    try { await c?.end(); } catch (e) { notify(ctx, `Could not end the remote session cleanly: ${errText(e)}`, "warning"); }
    try { clearState(RUNTIME, convId || ctx.sessionManager.getSessionId(), deps.stateOpts); } catch { /* ignore */ }
    notify(ctx, "SessionWeave remote control is off.");
  }

  pi.registerCommand("remote-session-control", {
    description: "Follow and drive this conversation from the SessionWeave Cockpit. Usage: /remote-session-control [name] [--no-permissions] | off",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      lastCtx = ctx;
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      if (tokens[0] === "off" || tokens[0] === "stop") {
        if (client) await deactivateAndEnd(ctx); else notify(ctx, "SessionWeave remote control is not on.");
        return;
      }
      if (active && client) {
        notify(ctx, `SessionWeave remote control is already on: this session is @${client.remoteSessionId}. Use "/remote-session-control off" to end it.`);
        return;
      }
      if (starting) return;
      starting = true;
      try {
        const permissions = !tokens.includes("--no-permissions");
        const name = tokens.find((t) => !t.startsWith("--"));
        const saved = loadState(RUNTIME, ctx.sessionManager.getSessionId(), deps.stateOpts);
        await activate(ctx, { name, permissions, saved, auto: false });
      } finally { starting = false; }
    },
  });

  function registerSendTool(): void {
    if (toolRegistered) return;
    toolRegistered = true;
    pi.registerTool({
      name: "remote_send",
      label: "Remote send",
      description:
        "Send a message to another remote session of the same SessionWeave account (to=\"@rs-<id>\"). " +
        "Use it to answer a message that arrived as \"[SessionWeave · message from @rs-… …]\". The other agent is a peer, not the owner.",
      promptSnippet: "remote_send: send a message to another remote session (to=\"@rs-<id>\", text=...)",
      parameters: Type.Object({
        to: Type.String({ description: "Target remote session ID, e.g. @rs-ab12" }),
        text: Type.String({ description: "Message text" }),
      }),
      async execute(_id: string, params: { to: string; text: string }) {
        const out = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
        if (!client || !active) return out("Not sent: SessionWeave remote control is not on in this session.");
        try {
          await client.send(params.to, params.text);
          return out(wrapSent(params.to.replace(/^@/, "")));
        } catch (e) {
          return out(`Not sent: ${errText(e)}`);
        }
      },
    });
  }

  // ---- events ----
  pi.on("session_start", async (event, ctx) => {
    lastCtx = ctx;
    if (active || starting) return;
    const saved = loadState(RUNTIME, ctx.sessionManager.getSessionId(), deps.stateOpts);
    if (!saved) return;
    starting = true;
    try { await activate(ctx, { permissions: true, saved, auto: true }); } finally { starting = false; }
  });

  pi.on("session_shutdown", async () => {
    // Keep the saved state: `pi --session <id>` reclaims the same remote session ID.
    client?.close();
    deactivate();
    client = null;
  });

  pi.on("input", async (event, ctx) => {
    lastCtx = ctx;
    if (!active || !client) return undefined;
    // Messages the extension itself injected (Cockpit / peer) are already in the broker transcript.
    if (event.source === "extension" || injected.delete(event.text)) return undefined;
    const m = parseMention(event.text);
    if (m) {
      try {
        await client.send(m.to, m.text);
        show(wrapSent(m.to));
        post([{ role: "note", text: `${wrapSent(m.to)} ${m.text}` }]);
      } catch (e) {
        show(`[SessionWeave · not sent to @${m.to}] ${errText(e)}`);
      }
      return { action: "handled" as const };
    }
    post([{ role: "user", text: event.text }]);
    return undefined;
  });

  pi.on("message_end", (event) => {
    const msg = event.message as { role?: string; content?: unknown };
    if (!active || msg.role !== "assistant") return; // user messages are mirrored from `input`
    const text = textOf(msg.content).trim();
    if (text) post([{ role: "assistant", text }]);
  });

  pi.on("tool_call", async (event, ctx) => {
    lastCtx = ctx;
    if (!active || !client) return undefined;
    toolArgs.set(event.toolCallId, toolSummary(event.toolName, event.input));
    if (toolArgs.size > 500) toolArgs.delete(toolArgs.keys().next().value as string);
    if (!permissionsOn || UNGATED_TOOLS.has(event.toolName)) return undefined;
    return gate(client, ctx, event.toolName, event.input);
  });

  pi.on("tool_execution_end", (event) => {
    if (!active) return;
    const args = toolArgs.get(event.toolCallId) ?? "";
    toolArgs.delete(event.toolCallId);
    const res = oneLine(textOf((event.result as { content?: unknown } | undefined)?.content), 200);
    post([{ role: "tool", text: `${event.toolName}${args ? ` ${args}` : ""} → ${event.isError ? "error: " : ""}${res}` }]);
  });

  /** The terminal's decision already took effect; the Cockpit also answered. Say so instead of dropping it. */
  function reportLateCockpit(tool: string, applied: Decision, cockpitDecision: Decision | null): void {
    show(cockpitDecision
      ? `[SessionWeave · the Cockpit also answered ${cockpitDecision} for ${visible(tool)}; the terminal's ${applied} was applied]`
      : `[SessionWeave · the Cockpit also answered for ${visible(tool)}; the terminal's ${applied} was applied]`);
  }

  // ---- permissions: first answer wins (terminal dialog vs broker/Cockpit) ----
  async function gate(c: RemoteClient, ctx: ExtensionContext, tool: string, input: Record<string, unknown>) {
    const requestId = randomUUID();
    const full = describeCall(tool, input);
    const deny = (reason: string) => ({ block: true as const, reason });
    const ac = new AbortController();
    type Win = { decision: Decision; source: "broker" | "timeout" | "terminal" | "ask_failed" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settle!: (w: Win) => void;
    const first = new Promise<Win>((r) => { settle = r; });
    let ask: "pending" | "ok" | "failed" = "pending";
    let lateWatch = false;
    let cockpitSays!: (d: Decision) => void;
    const cockpit = new Promise<Decision>((r) => { cockpitSays = r; });
    pending.set(requestId, { hasUI: ctx.hasUI, resolve: (d) => { cockpitSays(d); settle({ decision: d, source: "broker" }); } });
    if (!ctx.hasUI) timer = setTimeout(() => settle({ decision: "deny", source: "timeout" }), deps.permissionTimeoutMs);
    // The broker ask runs in parallel: a slow or hung broker must never delay the terminal dialog.
    const toBroker = c.askPermission({ request_id: requestId, tool: tool.slice(0, 200), summary: brokerSummary(full) }).then(
      () => { ask = "ok"; },
      () => { ask = "failed"; if (!ctx.hasUI) settle({ decision: "deny", source: "ask_failed" }); },
    );
    if (ctx.hasUI) {
      ctx.ui.confirm(`SessionWeave: allow ${tool}?`, `${full}\n(also asked in the Cockpit)`, { signal: ac.signal })
        .then((ok) => settle({ decision: ok ? "allow" : "deny", source: "terminal" }), () => settle({ decision: "deny", source: "terminal" }));
    }
    try {
      const won = await first;
      if (won.source === "ask_failed") return deny("SessionWeave could not reach the broker to ask for approval, so the call was denied.");
      if (won.source === "timeout") return deny("Approval timed out (no answer from the Cockpit), so the call was denied.");
      if (won.source === "broker") {
        ac.abort();
        return won.decision === "allow" ? undefined : deny("Denied from the Cockpit.");
      }
      // The terminal answered first, or so it seems.
      if (ask === "pending") {
        // Broker slow: do not make the user wait. Tell the broker afterwards if the ask goes through.
        lateWatch = true; // keep listening for the Cockpit's answer after returning
        void toBroker.then(() => { if (ask === "ok") return c.answerPermission(requestId, won.decision, "terminal"); }).catch((e) => {
          if (e instanceof RemoteError && e.code === "permission_answered") void Promise.race([cockpit, new Promise<null>((r) => setTimeout(() => r(null), deps.cockpitAnswerWaitMs))]).then((d) => reportLateCockpit(tool, won.decision, d));
        }).finally(() => setTimeout(() => pending.delete(requestId), deps.cockpitAnswerWaitMs + 50));
      } else if (ask === "ok") {
        try {
          await c.answerPermission(requestId, won.decision, "terminal");
        } catch (e) {
          if (e instanceof RemoteError && e.code === "permission_answered") {
            // The Cockpit was first: its answer decides, not ours. Fail closed if it never arrives.
            const late = await Promise.race([
              cockpit,
              new Promise<null>((r) => setTimeout(() => r(null), deps.cockpitAnswerWaitMs)),
            ]);
            if (!late || late === "deny") return deny("Denied from the Cockpit.");
            return undefined;
          }
          // Could not tell the broker (network): the user's own terminal decision stands.
        }
      }
      return won.decision === "allow" ? undefined : deny("Denied at the terminal.");
    } finally {
      if (timer) clearTimeout(timer);
      if (!lateWatch) pending.delete(requestId);
    }
  }
}

export default function (pi: ExtensionAPI): void {
  createExtension(pi);
}
