import { displayTool, isOwnRemoteTool } from "@sessionweave/remote-core/tool-name";
import { cleanStale, findClaudePid, writeCurrent, type PathOpts } from "./paths.ts";
import { ipcCall, type HookReply, type HookRequest } from "./ipc.ts";
import { socketPath } from "./paths.ts";

export interface HookDeps {
  paths?: PathOpts;
  claudePid(): number;
  call(req: HookRequest, timeoutMs: number): Promise<HookReply | null>;
}

const MIRROR_TIMEOUT_MS = 2000;
const SEND_TIMEOUT_MS = 18_000; // a typed @-mention waits for the broker (core request timeout 15 s)

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function inputSummary(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const i = input as Record<string, unknown>;
  for (const k of ["command", "file_path", "filePath", "path", "pattern", "query", "url", "description"]) {
    if (typeof i[k] === "string") return oneLine(i[k] as string, 200);
  }
  try { return oneLine(JSON.stringify(i), 200); } catch { return ""; }
}

function responseSummary(resp: unknown): string {
  if (resp == null) return "";
  if (typeof resp === "string") return oneLine(resp, 200);
  const r = resp as Record<string, unknown>;
  const parts = ["stdout", "stderr", "content", "output", "error"].filter((k) => typeof r[k] === "string" && r[k]).map((k) => r[k] as string);
  if (parts.length) return oneLine(parts.join(" "), 200);
  try { return oneLine(JSON.stringify(resp), 200); } catch { return ""; }
}

/** One transcript line for a finished tool call; none for this plugin's own tools (plumbing, not part of the conversation). */
export function toolEntry(p: { tool_name?: string; tool_input?: unknown; tool_response?: unknown }): { role: "tool"; text: string } {
  const args = inputSummary(p.tool_input);
  const res = responseSummary(p.tool_response);
  return { role: "tool", text: `${displayTool(p.tool_name)}${args ? ` ${args}` : ""}${res ? ` → ${res}` : ""}` };
}

/**
 * Handle one hook payload. Returns the JSON for stdout (null = print nothing). Never throws: a failing
 * hook must not disturb the session.
 */
export async function handleHook(p: any, deps: HookDeps): Promise<object | null> {
  if (!p || typeof p !== "object" || typeof p.hook_event_name !== "string") return null;
  const sid = typeof p.session_id === "string" ? p.session_id : "";
  try {
    switch (p.hook_event_name) {
      case "SessionStart": {
        if (!sid) return null;
        const pid = deps.claudePid();
        cleanStale(deps.paths);
        writeCurrent(pid, {
          session_id: sid,
          ...(typeof p.transcript_path === "string" ? { transcript_path: p.transcript_path } : {}),
          ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
          ...(typeof p.source === "string" ? { source: p.source } : {}),
        }, deps.paths);
        await deps.call({ op: "session_start", session_id: sid, ...(typeof p.source === "string" ? { source: p.source } : {}) }, MIRROR_TIMEOUT_MS);
        return null;
      }
      case "UserPromptSubmit": {
        if (typeof p.prompt !== "string") return null;
        // Only a real send may take long; every other prompt must not wait on a stuck server.
        const typedMention = /^\s*@rs-/i.test(p.prompt);
        const r = await deps.call({ op: "prompt", session_id: sid, prompt: p.prompt }, typedMention ? SEND_TIMEOUT_MS : MIRROR_TIMEOUT_MS);
        if (r?.action === "block") return { decision: "block", reason: r.reason };
        // Fail closed for a typed @rs- line: with no answer from the server (down, or slow) the line may or may not have been sent.
        if (r === null && typedMention) {
          return { decision: "block", reason: "[SessionWeave · not sent?] SessionWeave remote control did not answer, so whether this @rs- message was sent is unknown. It was not passed to the model. Check the Cockpit before sending it again." };
        }
        return r?.action === "pass" && r.notice ? { systemMessage: r.notice } : null;
      }
      case "PostToolUse":
        await deps.call({
          op: "mirror", session_id: sid, entries: isOwnRemoteTool(p.tool_name) ? [] : [toolEntry(p)],
          ...(typeof p.tool_name === "string" ? { tool: { name: p.tool_name, input: p.tool_input } } : {}),
        }, MIRROR_TIMEOUT_MS);
        return null;
      case "PostToolUseFailure": {
        const err = typeof p.error === "string" ? p.error : "";
        await deps.call({
          op: "mirror", session_id: sid,
          entries: isOwnRemoteTool(p.tool_name) ? [] : [{ role: "tool", text: `${toolEntry({ tool_name: p.tool_name, tool_input: p.tool_input }).text} → error: ${oneLine(err, 200)}` }],
          ...(typeof p.tool_name === "string" ? { tool: { name: p.tool_name, input: p.tool_input, failed: true } } : {}),
        }, MIRROR_TIMEOUT_MS);
        return null;
      }
      case "Stop": {
        const text = typeof p.last_assistant_message === "string" ? p.last_assistant_message.trim() : "";
        await deps.call({ op: "mirror", session_id: sid, entries: text ? [{ role: "assistant", text }] : [], turn_end: true }, MIRROR_TIMEOUT_MS);
        return null;
      }
    }
  } catch { /* swallow */ }
  return null;
}

export function realDeps(): HookDeps {
  let pid: number | null = null;
  const claudePid = () => (pid ??= findClaudePid(process.ppid));
  return { claudePid, call: (req, ms) => ipcCall(socketPath(claudePid()), req, ms) };
}
