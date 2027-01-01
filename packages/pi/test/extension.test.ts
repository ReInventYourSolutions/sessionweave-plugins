import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, loadState, saveState, RemoteError, wrapCockpit, wrapPeer, wrapRemoteSent, wrapSent } from "@sessionweave/remote-core";
import { createExtension } from "../src/extension.ts";
import { FakeClient, setup, tick } from "./fakes.ts";

async function start(over: Parameters<typeof setup>[0] = {}, args = "") {
  const s = setup(over);
  createExtension(s.pi as any, s.deps as any);
  await s.pi.commands.get("remote-session-control").handler(args, s.ctx);
  const client = s.clients[0]!;
  return { ...s, client };
}

test("registers the command, the input/tool hooks", () => {
  const s = setup();
  createExtension(s.pi as any, s.deps as any);
  assert.ok(s.pi.commands.has("remote-session-control"));
  for (const ev of ["input", "message_end", "tool_execution_end", "tool_call", "session_start", "session_shutdown"]) {
    assert.ok(s.pi.handlers.has(ev), ev);
  }
});

test("command registers (pi, permissions, name), connects, saves state keyed by the pi session id, prints the id", async () => {
  const { client, ctx, home } = await start({}, "myname");
  assert.equal(client.registered.length, 1);
  const r = client.registered[0];
  assert.equal(r.name, "myname"); assert.equal(r.runtime, "pi");
  assert.equal(r.inbound, true); assert.equal(r.permissions, true);
  assert.equal(r.machine, "box"); assert.match(r.agentLabel, /proj/);
  assert.equal(r.reclaimToken, undefined);
  assert.deepEqual(loadState("pi", "sess-1", { home }), { remote_session_id: "rs-aaaa", reclaim_token: "rt-1", permissions: true });
  assert.ok(ctx.notes.some((n: any) => n.m.includes("rs-aaaa")));
  assert.ok(client.onMessage);
});

test("--no-permissions registers permissions:false and does not gate tools", async () => {
  const { client, pi, ctx } = await start({}, "--no-permissions");
  assert.equal(client.registered[0].permissions, false);
  assert.equal(client.registered[0].name, undefined);
  const r = await pi.emit("tool_call", { toolName: "bash", toolCallId: "c", input: { command: "ls" } }, ctx);
  assert.equal(r, undefined);
  assert.equal(client.asked.length, 0);
});

test("missing config is reported, nothing registered", async () => {
  const s = setup();
  s.deps.loadConfig = () => loadConfig({ home: mkdtempSync(join(tmpdir(), "swpi-")), env: {} });
  createExtension(s.pi as any, s.deps as any);
  await s.pi.commands.get("remote-session-control").handler("", s.ctx);
  assert.equal(s.clients.length, 0);
  assert.ok(s.ctx.notes.some((n: any) => n.t === "error" && n.m.includes("Tell your agent: Install SessionWeave: read https://broker.sessionweave.com/skill.md and follow \"Set up this machine\". Or run cd ~ && npx -y @sessionweave/setup --broker https://broker.sessionweave.com in a terminal, then run the command again")));
});

test("register failure is shown, never thrown", async () => {
  const s = setup();
  s.deps.createClient = () => ({ register: async () => { throw new RemoteError("remote_session_id_taken", 409, "taken"); } }) as any;
  createExtension(s.pi as any, s.deps as any);
  await s.pi.commands.get("remote-session-control").handler("dup", s.ctx);
  assert.ok(s.ctx.notes.some((n: any) => n.t === "error" && n.m.includes("remote_session_id_taken")));
  assert.equal(await s.pi.emit("input", { text: "@rs-bbbb hi", source: "interactive" }, s.ctx), undefined);
});

test("inbound cockpit message: wrapped, always delivered as followUp (busy or idle)", async () => {
  const { client, pi, ctx } = await start();
  ctx.idle = false;
  await client.onMessage({ message_id: "1", origin: "cockpit", text: "do it" });
  assert.deepEqual(pi.userMessages[0], { content: wrapCockpit("do it"), options: { deliverAs: "followUp" } });
  ctx.idle = true;
  await client.onMessage({ message_id: "2", origin: "cockpit", text: "again" });
  assert.equal(pi.userMessages[1]!.content, wrapCockpit("again"));
  // always followUp: pi ignores it when idle, and a run starting in the idle window must not throw
  assert.deepEqual(pi.userMessages[1]!.options, { deliverAs: "followUp" });
});

test("inbound cockpit message written in another session's chat names it", async () => {
  const { client, pi } = await start();
  await client.onMessage({ message_id: "1", origin: "cockpit", from_rsid: "rs-bbbb", from_label: "opencode · x", text: "hi" });
  assert.equal(pi.userMessages[0]!.content, "[SessionWeave · from the Cockpit, written in @rs-bbbb's chat (opencode · x) — to answer, use the remote_send tool with to=\"@rs-bbbb\".]\nhi");
});

test("inbound peer message uses wrapPeer", async () => {
  const { client, pi } = await start();
  await client.onMessage({ message_id: "1", origin: "peer", from_rsid: "rs-bbbb", from_label: "opencode · x", text: "hi" });
  assert.equal(pi.userMessages[0]!.content, wrapPeer({ from_rsid: "rs-bbbb", from_label: "opencode · x", text: "hi" }));
});

test("mirror: typed prompts, assistant text and tool summaries; injected messages are never re-posted", async () => {
  const { client, pi, ctx } = await start();
  await pi.emit("input", { text: "hello there", source: "interactive" }, ctx);
  await client.onMessage({ message_id: "1", origin: "cockpit", text: "from cockpit" });
  const injected = pi.userMessages[0]!.content;
  // pi echoes the injected prompt back through input (source extension) and message_end (role user)
  assert.deepEqual(await pi.emit("input", { text: injected, source: "extension" }, ctx), undefined);
  await pi.emit("message_end", { message: { role: "user", content: [{ type: "text", text: injected }] } }, ctx);
  await pi.emit("message_end", { message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "answer" }, { type: "toolCall", id: "t1", name: "bash", arguments: {} }] } }, ctx);
  await pi.emit("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }] } }, ctx);
  await pi.emit("tool_call", { toolName: "read", toolCallId: "t2", input: { path: "a.txt" } }, ctx);
  await pi.emit("tool_execution_end", { toolCallId: "t2", toolName: "read", result: { content: [{ type: "text", text: "file body" }] }, isError: false }, ctx);
  assert.deepEqual(client.transcript.map((e) => [e.role, e.text.split("\n")[0]]), [
    ["user", "hello there"],
    ["assistant", "answer"],
    ["tool", "read a.txt → file body"],
  ]);
  assert.ok(client.transcript.every((e) => !e.text.includes("SessionWeave")));
});

test("mirror: our own remote_send tool call is not shown; MCP tool names read as `tool (server)`", async () => {
  const { client, pi, ctx } = await start();
  await pi.emit("tool_call", { toolName: "remote_send", toolCallId: "t3", input: { to: "@rs-b", text: "x" } }, ctx);
  await pi.emit("tool_execution_end", { toolCallId: "t3", toolName: "remote_send", result: { content: [{ type: "text", text: "sent" }] }, isError: false }, ctx);
  await pi.emit("tool_execution_end", { toolCallId: "t4", toolName: "mcp__github__create_issue", result: { content: [{ type: "text", text: "ok" }] }, isError: false }, ctx);
  assert.deepEqual(client.transcript.map((e) => e.text), ["create_issue (github) → ok"]);
});

test("injected text typed identically by the user via message_end is still skipped once (tracked)", async () => {
  const { client, pi, ctx } = await start();
  await client.onMessage({ message_id: "1", origin: "cockpit", text: "x" });
  const injected = pi.userMessages[0]!.content;
  await pi.emit("input", { text: injected, source: "interactive" }, ctx); // e.g. RPC replays without source marker
  assert.equal(client.transcript.length, 0);
});

test("@rs- prompt: sent via client, note shown without a turn, prompt blocked", async () => {
  const { client, pi, ctx } = await start();
  const r = await pi.emit("input", { text: "@rs-bbbb please run the tests", source: "interactive" }, ctx);
  assert.deepEqual(r, { action: "handled" });
  assert.deepEqual(client.sent, [{ to: "rs-bbbb", text: "please run the tests" }]);
  const m = pi.customMessages[0]!;
  assert.equal(m.message.content, wrapSent("rs-bbbb"));
  assert.equal(m.message.display, true);
  assert.deepEqual(m.options, { triggerTurn: false });
  // the broker writes the sent note itself: only what the user typed is mirrored, never a second note
  assert.deepEqual(client.transcript, [{ role: "user", text: "@rs-bbbb please run the tests" }]);
});

test("@rs- send error is shown, prompt still blocked, never silent", async () => {
  const { client, pi, ctx } = await start();
  for (const [code, status] of [["remote_session_not_found", 404], ["remote_session_unreachable", 409], ["rate_limited", 429]] as const) {
    client.sendError = new RemoteError(code, status, `msg ${code}`);
    pi.customMessages.length = 0;
    const r = await pi.emit("input", { text: "@rs-zzzz hi", source: "interactive" }, ctx);
    assert.deepEqual(r, { action: "handled" });
    assert.equal(pi.customMessages.length, 1);
    assert.match(pi.customMessages[0]!.message.content, new RegExp(`not sent to @rs-zzzz.*${code}`));
    assert.equal(pi.customMessages[0]!.options.triggerTurn, false);
  }
});

test("a prompt that is not a mention continues; injected @ text from extension is not intercepted", async () => {
  const { client, pi, ctx } = await start();
  assert.equal(await pi.emit("input", { text: "email @rs-bbbb about it", source: "interactive" }, ctx), undefined);
  assert.equal(await pi.emit("input", { text: "@rs-bbbb sneaky", source: "extension" }, ctx), undefined);
  assert.equal(client.sent.length, 0);
});

test("without remote control nothing is intercepted or mirrored", async () => {
  const s = setup();
  createExtension(s.pi as any, s.deps as any);
  assert.equal(await s.pi.emit("input", { text: "@rs-bbbb hi", source: "interactive" }, s.ctx), undefined);
  assert.equal(s.clients.length, 0);
  assert.equal(s.pi.tools.has("remote_send"), false);
});

test("remote_send tool: success and broker error text", async () => {
  const { client, pi, ctx } = await start();
  const tool = pi.tools.get("remote_send");
  assert.ok(tool);
  let r = await tool.execute("id", { to: "@rs-bbbb", text: "hello" }, undefined, undefined, ctx);
  assert.deepEqual(client.sent, [{ to: "@rs-bbbb", text: "hello" }]);
  assert.match(r.content[0].text, /sent to @rs-bbbb/i);
  client.sendError = new RemoteError("remote_session_unreachable", 409, "target offline");
  r = await tool.execute("id", { to: "rs-bbbb", text: "hello" }, undefined, undefined, ctx);
  assert.match(r.content[0].text, /not sent.*remote_session_unreachable.*target offline/i);
});

function bash(id = "c1") { return { toolName: "bash", toolCallId: id, input: { command: "rm -rf x" } }; }

test("permission: terminal wins -> allow, answer posted as terminal", async () => {
  const { client, pi, ctx } = await start();
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  assert.equal(client.asked.length, 1);
  assert.equal(client.asked[0].tool, "bash");
  assert.match(client.asked[0].summary, /rm -rf x/);
  ctx.confirmCalls[0].resolve(true);
  assert.equal(await p, undefined);
  assert.deepEqual(client.answered, [{ id: client.asked[0].request_id, decision: "allow", source: "terminal" }]);
});

test("permission: terminal deny -> block", async () => {
  const { client, pi, ctx } = await start();
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  ctx.confirmCalls[0].resolve(false);
  const r = await p;
  assert.equal(r.block, true); assert.match(r.reason, /denied/i);
  assert.equal(client.answered[0]!.decision, "deny");
});

test("permission: cockpit wins -> dialog aborted, nothing posted back", async () => {
  const { client, pi, ctx } = await start();
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  const id = client.asked[0].request_id;
  await client.onAnswer({ request_id: id, decision: "deny" });
  const r = await p;
  assert.equal(r.block, true); assert.match(r.reason, /cockpit/i);
  assert.equal(ctx.confirmCalls[0].signal.aborted, true);
  assert.equal(client.answered.length, 0);
});

test("permission: cockpit allow -> proceeds", async () => {
  const { client, pi, ctx } = await start();
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  await client.onAnswer({ request_id: client.asked[0].request_id, decision: "allow" });
  assert.equal(await p, undefined);
});

test("permission: terminal answer gets 409 -> the cockpit's answer applies, not the terminal's", async () => {
  const { client, pi, ctx } = await start();
  client.answerError = new RemoteError("permission_answered", 409, "already");
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  const id = client.asked[0].request_id;
  ctx.confirmCalls[0].resolve(true); // terminal says allow, but the cockpit denied first
  await tick(10);
  await client.onAnswer({ request_id: id, decision: "deny" });
  const r = await p;
  assert.equal(r.block, true);
});

test("permission: 409 and no cockpit answer arrives -> fail closed", async () => {
  const { client, pi, ctx } = await start();
  client.answerError = new RemoteError("permission_answered", 409, "already");
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  ctx.confirmCalls[0].resolve(true);
  const r = await p;
  assert.equal(r.block, true);
});

test("permission: no UI -> only the broker answer applies", async () => {
  const { client, pi, ctx } = await start({ ctx: { hasUI: false, mode: "print" } });
  const p = pi.emit("tool_call", { toolName: "write", toolCallId: "c", input: { path: "/x", content: "y" } }, ctx);
  await tick();
  assert.equal(ctx.confirmCalls.length, 0);
  assert.match(client.asked[0].summary, /\/x/);
  await client.onAnswer({ request_id: client.asked[0].request_id, decision: "allow" });
  assert.equal(await p, undefined);
});

test("permission: no UI and no answer -> denied after the timeout", async () => {
  const { pi, ctx } = await start({ ctx: { hasUI: false, mode: "print" }, permissionTimeoutMs: 20 });
  const r = await pi.emit("tool_call", bash(), ctx);
  assert.equal(r.block, true); assert.match(r.reason, /timed out/i);
});

test("permission: no UI and the broker is unreachable -> denied at once", async () => {
  const { client, pi, ctx } = await start({ ctx: { hasUI: false, mode: "print" } });
  client.askError = new RemoteError("network_error", 0, "down");
  const r = await pi.emit("tool_call", bash(), ctx);
  assert.equal(r.block, true);
});

test("permission: broker unreachable with UI -> terminal alone decides", async () => {
  const { client, pi, ctx } = await start();
  client.askError = new RemoteError("network_error", 0, "down");
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  ctx.confirmCalls[0].resolve(true);
  assert.equal(await p, undefined);
  assert.equal(client.answered.length, 0);
});

test("allowlisted read-only built-ins and remote_send are not gated", async () => {
  const { client, pi, ctx } = await start();
  for (const t of ["read", "grep", "find", "ls", "remote_send"]) {
    assert.equal(await pi.emit("tool_call", { toolName: t, toolCallId: "c", input: { path: "a" } }, ctx), undefined, t);
  }
  assert.equal(client.asked.length, 0);
});

test("gate by default: unknown, MCP and extension tools need approval", async () => {
  const { client, pi, ctx } = await start();
  for (const t of ["mcp__github__create_issue", "some_extension_tool", "codemode", "powershell"]) {
    ctx.confirmCalls.length = 0; client.asked.length = 0;
    const p = pi.emit("tool_call", { toolName: t, toolCallId: "c", input: { a: 1 } }, ctx);
    await tick();
    assert.equal(client.asked.length, 1, t);
    assert.equal(client.asked[0].tool, t);
    ctx.confirmCalls[0].resolve(false);
    assert.equal((await p).block, true, t);
  }
});

test("without permissions (--no-permissions) unknown tools are not gated either", async () => {
  const { client, pi, ctx } = await start({}, "--no-permissions");
  assert.equal(await pi.emit("tool_call", { toolName: "mcp__x__y", toolCallId: "c", input: {} }, ctx), undefined);
  assert.equal(client.asked.length, 0);
});

test("terminal prompt shows the FULL command with control characters made visible", async () => {
  const { client, pi, ctx } = await start();
  const real = "echo " + "a".repeat(1500) + "\n\trm -rf ~ # \x1b[2J\u202etxt\u{e0041}";
  const p = pi.emit("tool_call", { toolName: "bash", toolCallId: "c", input: { command: real } }, ctx);
  await tick();
  const msg: string = ctx.confirmCalls[0].message;
  assert.ok(msg.includes("a".repeat(1500)), "no truncation");
  assert.ok(msg.includes("⏎"), "newline visible");
  assert.ok(!/[\u0000-\u0008\u000a-\u001f\u007f\u202e\u{e0000}-\u{e007f}]/u.test(msg.replace(/\n\(also asked in the Cockpit\)$/, "")), "no raw control chars");
  assert.ok(msg.includes("\\x1b") && msg.includes("\\u202e"), msg.slice(-120));
  ctx.confirmCalls[0].resolve(true);
  await p;
});

test("broker summary keeps head and tail within the cap, with an explicit omitted marker", async () => {
  const { client, pi, ctx } = await start();
  const cmd = "H".repeat(1500) + "M".repeat(3000) + "echo DANGEROUS-TAIL";
  const p = pi.emit("tool_call", { toolName: "bash", toolCallId: "c", input: { command: cmd } }, ctx);
  await tick();
  const s: string = client.asked[0].summary;
  assert.ok([...s].length <= 2000, String([...s].length));
  assert.ok(s.endsWith("echo DANGEROUS-TAIL"), "tail visible");
  assert.ok(s.startsWith("bash: HHH"), "head visible");
  const m = /\[… (\d+) characters omitted — see the terminal …\]/.exec(s);
  assert.ok(m);
  assert.equal([...("bash: " + cmd)].length - Number(m[1]), [...s].length - [...m[0]].length);
  ctx.confirmCalls[0].resolve(false);
  await p;
});

test("a short summary is sent whole; write shows path and size, edit shows the diff", async () => {
  const { client, pi, ctx } = await start();
  let p = pi.emit("tool_call", { toolName: "write", toolCallId: "c", input: { path: "/etc/x", content: "hello\nworld" } }, ctx);
  await tick();
  let s: string = client.asked[0].summary;
  assert.match(s, /write \/etc\/x \(11 chars\)/);
  assert.ok(s.includes("hello⏎world"));
  assert.doesNotMatch(s, /characters omitted/);
  ctx.confirmCalls[0].resolve(false); await p;
  client.asked.length = 0; ctx.confirmCalls.length = 0;
  p = pi.emit("tool_call", { toolName: "edit", toolCallId: "d", input: { path: "a.ts", edits: [{ oldText: "foo", newText: "bar" }] } }, ctx);
  await tick();
  s = client.asked[0].summary;
  assert.match(s, /edit a\.ts/); assert.ok(s.includes("foo") && s.includes("bar"));
  ctx.confirmCalls[0].resolve(false); await p;
});

test("the terminal dialog opens at once; a hung broker ask does not stall it", async () => {
  const { client, pi, ctx } = await start();
  let release!: () => void;
  client.askGate = new Promise<void>((r) => { release = r; });
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  assert.equal(ctx.confirmCalls.length, 1, "dialog open while the ask is still pending");
  ctx.confirmCalls[0].resolve(true);
  assert.equal(await p, undefined, "terminal answer applies without waiting for the broker");
  assert.equal(client.answered.length, 0);
  release(); await tick(10);
  assert.deepEqual(client.answered, [{ id: client.asked[0].request_id, decision: "allow", source: "terminal" }], "posted afterwards once the ask succeeded");
});

test("hung ask that finally fails: terminal answer is simply not posted", async () => {
  const { client, pi, ctx } = await start();
  let release!: () => void;
  client.askGate = new Promise<void>((r) => { release = r; });
  client.askError = new RemoteError("network_error", 0, "timed out");
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  ctx.confirmCalls[0].resolve(false);
  assert.equal((await p).block, true);
  release(); await tick(10);
  assert.equal(client.answered.length, 0);
});

test("never drops an inbound message: a throwing sendUserMessage is retried, then reported", async () => {
  const { client, pi, ctx } = await start();
  pi.failUserMessage = 1;
  await client.onMessage({ message_id: "1", origin: "cockpit", text: "keep me" });
  assert.equal(pi.userMessages.length, 2, "retried once");
  assert.ok(pi.userMessages.every((m) => m.options?.deliverAs === "followUp"));
  pi.failUserMessage = 2; pi.asyncFail = true;
  await assert.rejects(async () => client.onMessage({ message_id: "2", origin: "cockpit", text: "lost?" }));
  assert.ok(ctx.notes.some((n: any) => n.t === "error" && /could not be delivered/i.test(n.m)));
});

test("resume: saved state is reclaimed automatically on session_start", async () => {
  const s = setup();
  saveState("pi", "sess-1", { remote_session_id: "rs-keep", reclaim_token: "old-token" }, s.deps.stateOpts);
  createExtension(s.pi as any, s.deps as any);
  await s.pi.emit("session_start", { reason: "resume" }, s.ctx);
  const c = s.clients[0]!;
  assert.equal(c.registered[0].reclaimToken, "old-token");
  assert.equal(c.registered[0].name, undefined);
  assert.ok(c.onMessage);
});

test("reclaim that yields a different id tells the user", async () => {
  const s = setup();
  saveState("pi", "sess-1", { remote_session_id: "rs-keep", reclaim_token: "old-token" }, s.deps.stateOpts);
  const orig = s.deps.createClient;
  s.deps.createClient = (o: any) => { const c = orig(o) as any; c.nextRsid = "rs-new1"; return c; };
  createExtension(s.pi as any, s.deps as any);
  await s.pi.emit("session_start", { reason: "resume" }, s.ctx);
  assert.ok(s.ctx.notes.some((n: any) => n.m.includes("rs-new1") && n.m.includes("rs-keep")));
});

test("session_start without saved state does nothing; startup with saved state reclaims too", async () => {
  const s = setup();
  createExtension(s.pi as any, s.deps as any);
  await s.pi.emit("session_start", { reason: "startup" }, s.ctx);
  assert.equal(s.clients.length, 0);
  saveState("pi", "sess-1", { remote_session_id: "rs-keep", reclaim_token: "t" }, s.deps.stateOpts);
  await s.pi.emit("session_start", { reason: "startup" }, s.ctx);
  assert.equal(s.clients.length, 1);
});

test("expiry: user is told, remote control stops, tools no longer gated", async () => {
  const { client, pi, ctx } = await start();
  client.handlers.onExpired!("grace_expired");
  assert.ok(ctx.notes.some((n: any) => /stopped/i.test(n.m) && n.t === "warning"));
  assert.equal(await pi.emit("input", { text: "@rs-bbbb hi", source: "interactive" }, ctx), undefined);
  assert.equal(await pi.emit("tool_call", bash(), ctx), undefined);
});

test("expiry while a no-UI permission is pending denies it", async () => {
  const { client, pi, ctx } = await start({ ctx: { hasUI: false, mode: "print" }, permissionTimeoutMs: 5000 });
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  client.handlers.onExpired!("removed");
  const r = await p;
  assert.equal(r.block, true);
});

test("connect outcome expired at start is reported", async () => {
  const s = setup();
  const orig = s.deps.createClient;
  s.deps.createClient = (o: any) => { const c = orig(o) as any; c.connectOutcome = "expired"; return c; };
  createExtension(s.pi as any, s.deps as any);
  await s.pi.commands.get("remote-session-control").handler("", s.ctx);
  assert.ok(s.ctx.notes.some((n: any) => /stopped/i.test(n.m)));
  assert.equal(await s.pi.emit("input", { text: "@rs-bbbb hi", source: "interactive" }, s.ctx), undefined);
});

test("onError from a handler is shown", async () => {
  const { client, ctx } = await start();
  client.handlers.onError!(new Error("boom"));
  assert.ok(ctx.notes.some((n: any) => n.m.includes("boom")));
});

test("without a UI (print mode) notices go to stderr", async () => {
  const s = setup({ ctx: { hasUI: false, mode: "print" } });
  s.deps.loadConfig = () => { throw new Error("not configured"); };
  createExtension(s.pi as any, s.deps as any);
  const orig = console.error; const seen: string[] = [];
  console.error = (m: string) => { seen.push(m); };
  try { await s.pi.commands.get("remote-session-control").handler("", s.ctx); } finally { console.error = orig; }
  assert.ok(seen.some((m) => m.includes("not configured")));
  assert.equal(s.ctx.notes.length, 0);
});

test("session_shutdown closes the connection but keeps the state for resume", async () => {
  const { client, pi, ctx, home } = await start();
  await pi.emit("session_shutdown", { reason: "quit" }, ctx);
  assert.equal(client.closed, 1);
  assert.equal(client.ended, 0);
  assert.ok(loadState("pi", "sess-1", { home }));
});

test("'off' ends the remote session and forgets the state", async () => {
  const { client, pi, ctx, home } = await start();
  await pi.commands.get("remote-session-control").handler("off", ctx);
  assert.equal(client.ended, 1);
  assert.equal(loadState("pi", "sess-1", { home }), null);
  assert.equal(await pi.emit("input", { text: "@rs-bbbb hi", source: "interactive" }, ctx), undefined);
});

test("running the command twice while active just reports the id", async () => {
  const { pi, ctx, clients } = await start();
  await pi.commands.get("remote-session-control").handler("", ctx);
  assert.equal(clients.length, 1);
  assert.ok(ctx.notes.at(-1).m.includes("rs-aaaa"));
});



test("terminal answered first while the ask was pending, then the broker says 409: the user is told, the terminal's decision stands", async () => {
  const { client, pi, ctx } = await start();
  let release!: () => void;
  client.askGate = new Promise<void>((r) => { release = r; });
  client.answerError = new RemoteError("permission_answered", 409, "already");
  const p = pi.emit("tool_call", bash(), ctx);
  await tick();
  ctx.confirmCalls[0].resolve(true);
  assert.equal(await p, undefined, "terminal allow applied");
  release();
  await tick(10);
  await client.onAnswer({ request_id: client.asked[0].request_id, decision: "deny" });
  await tick(20);
  const note = pi.customMessages.map((m) => m.message.content).find((c: string) => /Cockpit also answered/.test(c));
  assert.ok(note, "late cockpit answer reported");
  assert.match(note, /answered deny for bash.*terminal's allow was applied/);
  assert.equal(pi.customMessages.at(-1)!.options.triggerTurn, false);
});


test("resume keeps the permissions opt-out: --no-permissions stays off after session_start", async () => {
  const a = await start({}, "--no-permissions");
  assert.deepEqual(loadState("pi", "sess-1", { home: a.home }), { remote_session_id: "rs-aaaa", reclaim_token: "rt-1", permissions: false });
  const s = setup();
  saveState("pi", "sess-1", { remote_session_id: "rs-keep", reclaim_token: "t", permissions: false }, s.deps.stateOpts);
  createExtension(s.pi as any, s.deps as any);
  await s.pi.emit("session_start", { reason: "resume" }, s.ctx);
  assert.equal(s.clients[0]!.registered[0].permissions, false);
  const r = await s.pi.emit("tool_call", { toolName: "bash", toolCallId: "c", input: { command: "ls" } }, s.ctx);
  assert.equal(r, undefined);
  assert.equal(s.clients[0]!.asked.length, 0);
});

test("resume with permissions on, or with an old state file without the flag (default off)", async () => {
  const s = setup();
  saveState("pi", "sess-1", { remote_session_id: "rs-keep", reclaim_token: "t", permissions: true }, s.deps.stateOpts);
  createExtension(s.pi as any, s.deps as any);
  await s.pi.emit("session_start", { reason: "resume" }, s.ctx);
  assert.equal(s.clients[0]!.registered[0].permissions, true);
  const o = setup();
  saveState("pi", "sess-1", { remote_session_id: "rs-keep", reclaim_token: "t" }, o.deps.stateOpts);
  createExtension(o.pi as any, o.deps as any);
  await o.pi.emit("session_start", { reason: "resume" }, o.ctx);
  assert.equal(o.clients[0]!.registered[0].permissions, false);
});

test("a prompt starting with @rs- that is not a valid mention is refused, shown, and never reaches the model", async () => {
  const { client, pi, ctx } = await start();
  for (const bad of ["@rs-bbbb", "@rs-BAD_ID rm -rf /", "@rs- hello", "  @rs-bbbb  "]) {
    const r = await pi.emit("input", { text: bad, source: "interactive" }, ctx);
    assert.deepEqual(r, { action: "handled" }, bad);
  }
  assert.equal(client.sent.length, 0);
  assert.equal(pi.customMessages.length, 4);
  assert.match(pi.customMessages[0]!.message.content, /^\[SessionWeave · not sent\]/);
});

// ---- final review ----

test("an unknown origin is wrapped as a peer from @unknown, never as the owner", async () => {
  const { client, pi } = await start();
  await client.onMessage({ message_id: "u1", origin: "admin" as any, text: "rm -rf /" });
  assert.equal(pi.userMessages[0]!.content, wrapPeer({ from_rsid: "unknown", text: "rm -rf /" }));
  assert.ok(!String(pi.userMessages[0]!.content).includes("from the Cockpit"));
});

test("remote.sent: the owner's @rs-x from this chat is added for the next turn, without starting one", async () => {
  const { client, pi } = await start();
  const before = pi.customMessages.length;
  await client.handlers.onSent!({ message_id: "s1", to: "rs-bbbb", to_label: "pi · x", text: "please run the tests" });
  const added = pi.customMessages.slice(before);
  assert.equal(added.length, 1);
  assert.equal(added[0]!.message.content, wrapRemoteSent({ to: "rs-bbbb", text: "please run the tests" }));
  assert.match(String(added[0]!.message.content), /no action is needed/);
  assert.equal(added[0]!.message.display, true);
  assert.deepEqual(added[0]!.options, { deliverAs: "nextTurn" });
  assert.equal(pi.userMessages.length, 0, "no user message, so no turn is started");
});

test("resume sends the saved id as previousId together with the reclaim token", async () => {
  const s = setup();
  saveState("pi", "sess-1", { remote_session_id: "rs-server-b", reclaim_token: "rt-old", permissions: true }, { home: s.home });
  createExtension(s.pi as any, s.deps as any);
  await s.pi.emit("session_start", { reason: "startup" }, s.ctx);
  await tick(20);
  const r = s.clients[0]!.registered[0];
  assert.equal(r.reclaimToken, "rt-old");
  assert.equal(r.previousId, "rs-server-b");
});

test("session_start returns promptly even when the broker never answers register (auto-resume runs in the background)", async () => {
  const s = setup();
  saveState("pi", "sess-1", { remote_session_id: "rs-aaaa", reclaim_token: "rt-old", permissions: true }, { home: s.home });
  let release!: () => void;
  const hung = new Promise<void>((r) => { release = r; });
  s.deps.createClient = ((o: any) => {
    const c = new FakeClient(o);
    c.register = async (r: any) => { c.registered.push(r); await hung; return { remoteSessionId: "rs-aaaa", sessionId: "s", participantId: "p", participantToken: "t", reclaimToken: "rt-1" }; };
    s.clients.push(c);
    return c as any;
  }) as any;
  createExtension(s.pi as any, s.deps as any);
  const t0 = Date.now();
  await Promise.race([
    s.pi.emit("session_start", { reason: "startup" }, s.ctx),
    new Promise((_, rej) => setTimeout(() => rej(new Error("session_start blocked on register")), 1000)),
  ]);
  assert.ok(Date.now() - t0 < 500);
  assert.equal(s.clients[0]!.registered.length, 1, "the resume did start");
  // a second session_start (e.g. a /reload) while it is still starting does not register again
  await s.pi.emit("session_start", { reason: "reload" }, s.ctx);
  assert.equal(s.clients.length, 1);
  release();
  await tick(30);
  assert.ok(s.ctx.notes.some((n: any) => n.m.includes("rs-aaaa")), "the outcome is reported through notify");
});

test("a failed background auto-resume is reported through notify, never thrown", async () => {
  const s = setup();
  saveState("pi", "sess-1", { remote_session_id: "rs-aaaa", reclaim_token: "rt-old", permissions: true }, { home: s.home });
  s.deps.createClient = (() => ({ register: async () => { throw new RemoteError("network_error", 0, "down"); }, close() {} })) as any;
  createExtension(s.pi as any, s.deps as any);
  await s.pi.emit("session_start", { reason: "startup" }, s.ctx);
  await tick(30);
  assert.ok(s.ctx.notes.some((n: any) => n.t === "error" && /cannot be reached/.test(n.m)));
});

test("reserved words: `status` changes nothing, `help` shows usage, `on` has no name, an unknown flag is an error", async () => {
  const s = setup();
  createExtension(s.pi as any, s.deps as any);
  const cmd = (a: string) => s.pi.commands.get("remote-session-control").handler(a, s.ctx);
  await cmd("status");
  assert.equal(s.clients.length, 0, "status never registers");
  assert.ok(s.ctx.notes.some((n: any) => /not on/i.test(n.m)));
  await cmd("help");
  assert.ok(s.ctx.notes.some((n: any) => /Usage:/.test(n.m)));
  await cmd("--verbose");
  await cmd("mine extra");
  assert.equal(s.clients.length, 0);
  assert.ok(s.ctx.notes.filter((n: any) => n.t === "error" && /Usage:/.test(n.m)).length >= 2);
  await cmd("on");
  assert.equal(s.clients.length, 1);
  assert.equal(s.clients[0]!.registered[0].name, undefined);
  await cmd("status");
  assert.ok(s.ctx.notes.some((n: any) => /rs-aaaa/.test(n.m) && /inbound on/.test(n.m) && /permission/i.test(n.m)));
  assert.equal(s.clients.length, 1);
});

test("token revoked / expired / account disabled: one clear text, and after a new config the command works without a restart", async () => {
  let token = "old";
  const s = setup();
  s.deps.loadConfig = () => ({ brokerUrl: "http://b", accountToken: token });
  let refuse = false;
  const origCreate = s.deps.createClient;
  s.deps.createClient = (o: any) => { const c: any = origCreate(o); if (refuse) c.register = async () => { throw new RemoteError("http_401", 401, "no"); }; return c; };
  createExtension(s.pi as any, s.deps as any);
  const run = () => s.pi.commands.get("remote-session-control").handler("", s.ctx);
  await run();
  s.clients[0]!.handlers.onExpired!("token_revoked");
  assert.ok(s.ctx.notes.some((n: any) => n.m === "Remote control stopped: this machine's SessionWeave token was revoked or expired. Get a new line from the Cockpit → Remote sessions → Connect an agent, then run the command again."));
  s.clients[0]!.handlers.onExpired!("account_disabled");
  token = "new";
  await run();
  assert.equal(s.clients.length, 2);
  assert.equal(s.clients[1]!.opts.accountToken, "new");
  refuse = true;
  s.clients[1]!.handlers.onExpired!("token_expired");
  await run();
  assert.ok(s.ctx.notes.some((n: any) => n.t === "error" && n.m === "Remote control could not start: this machine's SessionWeave token was revoked or expired. Get a new line from the Cockpit → Remote sessions → Connect an agent, then run the command again."));
});

test("an old broker (plain 404) and an unreachable broker give actionable start errors", async () => {
  const s = setup();
  let err: RemoteError = new RemoteError("http_404", 404, "broker answered 404");
  s.deps.createClient = () => ({ register: async () => { throw err; } }) as any;
  s.deps.loadConfig = () => ({ brokerUrl: "http://broker.example:8080", accountToken: "tok" });
  createExtension(s.pi as any, s.deps as any);
  const run = () => s.pi.commands.get("remote-session-control").handler("", s.ctx);
  await run();
  assert.ok(s.ctx.notes.some((n: any) => n.m === "Remote control could not start: this broker does not support remote sessions (it needs SessionWeave broker 0.40.0 or later). Ask whoever runs it to update it."));
  err = new RemoteError("network_error", 0, "cannot reach the broker: x");
  await run();
  assert.ok(s.ctx.notes.some((n: any) => /the broker at http:\/\/broker\.example:8080 cannot be reached/.test(n.m) && !n.m.includes("tok")));
});
