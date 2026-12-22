import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { handleHook, toolEntry, type HookDeps } from "../src/hooks.ts";
import { readCurrent, claudeDir } from "../src/paths.ts";
import type { HookReply, HookRequest } from "../src/ipc.ts";

function mk(reply: HookReply | null = { action: "pass" }) {
  const home = mkdtempSync(join(tmpdir(), "swch-"));
  const calls: { req: HookRequest; timeoutMs: number }[] = [];
  const deps: HookDeps = {
    paths: { home }, claudePid: () => 777,
    call: async (req, timeoutMs) => { calls.push({ req, timeoutMs }); return reply; },
  };
  return { home, calls, deps };
}
const base = { session_id: "sess-9", transcript_path: "/tmp/t.jsonl", cwd: "/work", permission_mode: "default" };

test("SessionStart writes current-<claude pid>.json (0600, dir 0700) and tells the server", async () => {
  const { home, calls, deps } = mk();
  const out = await handleHook({ ...base, hook_event_name: "SessionStart", source: "resume", model: "m" }, deps);
  assert.equal(out, null);
  const file = join(claudeDir({ home }), "current-777.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(claudeDir({ home })).mode & 0o777, 0o700);
  assert.deepEqual(readCurrent(777, { home }), { session_id: "sess-9", transcript_path: "/tmp/t.jsonl", cwd: "/work", source: "resume", claude_pid: 777 });
  assert.deepEqual(calls[0]!.req, { op: "session_start", session_id: "sess-9", source: "resume" });
});

test("UserPromptSubmit: a pass reply prints nothing, a block reply blocks the prompt with the reason", async () => {
  const a = mk({ action: "pass" });
  assert.equal(await handleHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "hello" }, a.deps), null);
  assert.deepEqual(a.calls[0]!.req, { op: "prompt", session_id: "sess-9", prompt: "hello" });
  const b = mk({ action: "block", reason: "[SessionWeave · sent to @rs-x]" });
  assert.deepEqual(await handleHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "@rs-x hi" }, b.deps),
    { decision: "block", reason: "[SessionWeave · sent to @rs-x]" });
});

test("UserPromptSubmit with no reachable server passes an ordinary prompt through", async () => {
  const { deps } = mk(null);
  assert.equal(await handleHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "hello there" }, deps), null);
});

test("a typed @rs- prompt is never passed to the model when the server does not answer (fail closed, state unknown)", async () => {
  const { deps } = mk(null);
  for (const prompt of ["@rs-x hi", "  @RS-x hi", "@rs- malformed"]) {
    const out: any = await handleHook({ ...base, hook_event_name: "UserPromptSubmit", prompt }, deps);
    assert.equal(out.decision, "block", prompt);
    assert.match(out.reason, /not sent|state is unknown|may or may not/i);
    assert.match(out.reason, /@rs-/);
  }
});

test("a notice from the server (remote control stopped) is shown to the user once, not to the model", async () => {
  const { deps } = mk({ action: "pass", notice: "SessionWeave remote control stopped (grace_expired)." });
  const out: any = await handleHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "hello" }, deps);
  assert.deepEqual(out, { systemMessage: "SessionWeave remote control stopped (grace_expired)." });
});

test("PostToolUse mirrors a one-line tool summary", async () => {
  const { calls, deps } = mk();
  await handleHook({ ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls -la\necho  hi" }, tool_response: { stdout: "a\nb", stderr: "" }, tool_use_id: "t1" }, deps);
  const req: any = calls[0]!.req;
  assert.equal(req.op, "mirror");
  assert.equal(req.entries[0].role, "tool");
  assert.deepEqual(req.tool, { name: "Bash", input: { command: "ls -la\necho  hi" } });
  assert.match(req.entries[0].text, /^Bash ls -la echo hi → /);
  assert.ok(!req.entries[0].text.includes("\n"));
});

test("toolEntry caps long inputs and results and handles missing fields", () => {
  const e = toolEntry({ tool_name: "Write", tool_input: { file_path: "/x/" + "y".repeat(500) }, tool_response: "z".repeat(1000) });
  assert.ok(e.text.length < 500);
  assert.match(toolEntry({ tool_name: "T" }).text, /^T/);
  assert.match(toolEntry({ tool_name: "Odd", tool_input: { a: 1 } }).text, /\{"a":1\}/);
});

test("Stop mirrors the assistant's final text; empty text is skipped", async () => {
  const { calls, deps } = mk();
  await handleHook({ ...base, hook_event_name: "Stop", last_assistant_message: "All done." }, deps);
  assert.deepEqual(calls[0]!.req, { op: "mirror", session_id: "sess-9", entries: [{ role: "assistant", text: "All done." }], turn_end: true });
  await handleHook({ ...base, hook_event_name: "Stop", last_assistant_message: "  " }, deps);
  assert.deepEqual(calls[1]!.req, { op: "mirror", session_id: "sess-9", entries: [], turn_end: true }, "still tells the server the turn ended");
});

test("unknown events and garbage payloads are ignored", async () => {
  const { calls, deps } = mk();
  assert.equal(await handleHook({ hook_event_name: "Nope" }, deps), null);
  assert.equal(await handleHook(null as any, deps), null);
  assert.equal(await handleHook({ hook_event_name: "UserPromptSubmit" }, deps), null);
  assert.equal(calls.length, 0);
});

test("mirror hooks use a short timeout, the prompt hook a long one", async () => {
  const { calls, deps } = mk();
  await handleHook({ ...base, hook_event_name: "Stop", last_assistant_message: "x" }, deps);
  await handleHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "x" }, deps);
  await handleHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: " @rs-abcd hi" }, deps);
  assert.ok(calls[0]!.timeoutMs <= 3000);
  assert.ok(calls[1]!.timeoutMs <= 3000, "an ordinary prompt never waits long on the server");
  assert.ok(calls[2]!.timeoutMs >= 10000, "a send may wait for the broker");
});

test("PostToolUseFailure mirrors an error line and reports the tool as failed", async () => {
  const { calls, deps } = mk();
  await handleHook({ ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "false" }, error: "Exit code 1\nboom", tool_use_id: "t1" }, deps);
  const req: any = calls[0]!.req;
  assert.deepEqual(req.tool, { name: "Bash", input: { command: "false" }, failed: true });
  assert.match(req.entries[0].text, /^Bash false → error: Exit code 1 boom/);
});

test("our own remote_control / remote_send tool calls are not mirrored; other tools show readably as `tool (server)`", async () => {
  const a = mk();
  for (const tool_name of ["mcp__plugin_sessionweave_sessionweave__remote_control", "mcp__plugin_sessionweave_sessionweave__remote_send"]) {
    await handleHook({ ...base, hook_event_name: "PostToolUse", tool_name, tool_input: { action: "on" }, tool_response: "x" }, a.deps);
  }
  assert.equal(a.calls.length, 2);
  for (const c of a.calls) assert.deepEqual((c.req as any).entries, [], "nothing mirrored");
  assert.equal((a.calls[0]!.req as any).tool.name, "mcp__plugin_sessionweave_sessionweave__remote_control", "still told to the server (permission correlation)");
  const b = mk();
  await handleHook({ ...base, hook_event_name: "PostToolUse", tool_name: "mcp__github__create_issue", tool_input: { title: "t" }, tool_response: "ok" }, b.deps);
  assert.equal((b.calls[0]!.req as any).entries[0].text, `create_issue (github) {"title":"t"} → ok`);
  const c = mk();
  await handleHook({ ...base, hook_event_name: "PostToolUseFailure", tool_name: "mcp__plugin_sessionweave_sessionweave__remote_send", tool_input: {}, error: "x" }, c.deps);
  assert.deepEqual((c.calls[0]!.req as any).entries, []);
});
