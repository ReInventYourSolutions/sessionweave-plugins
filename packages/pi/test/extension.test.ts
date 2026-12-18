import assert from "node:assert/strict";
import { test } from "node:test";
import { loadState, saveState, RemoteError, wrapCockpit, wrapPeer, wrapSent } from "@sessionweave/remote-core";
import { createExtension } from "../src/extension.ts";
import { setup, tick } from "./fakes.ts";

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
  assert.deepEqual(loadState("pi", "sess-1", { home }), { remote_session_id: "rs-aaaa", reclaim_token: "rt-1" });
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
  s.deps.loadConfig = () => { throw new Error("not configured"); };
  createExtension(s.pi as any, s.deps as any);
  await s.pi.commands.get("remote-session-control").handler("", s.ctx);
  assert.equal(s.clients.length, 0);
  assert.ok(s.ctx.notes.some((n: any) => n.t === "error" && n.m.includes("not configured")));
});

test("register failure is shown, never thrown", async () => {
  const s = setup();
  s.deps.createClient = () => ({ register: async () => { throw new RemoteError("remote_session_id_taken", 409, "taken"); } }) as any;
  createExtension(s.pi as any, s.deps as any);
  await s.pi.commands.get("remote-session-control").handler("dup", s.ctx);
  assert.ok(s.ctx.notes.some((n: any) => n.t === "error" && n.m.includes("remote_session_id_taken")));
  assert.equal(await s.pi.emit("input", { text: "@rs-bbbb hi", source: "interactive" }, s.ctx), undefined);
});

test("inbound cockpit message: wrapped, followUp while busy, no deliverAs while idle", async () => {
  const { client, pi, ctx } = await start();
  ctx.idle = false;
  await client.onMessage({ message_id: "1", origin: "cockpit", text: "do it" });
  assert.deepEqual(pi.userMessages[0], { content: wrapCockpit("do it"), options: { deliverAs: "followUp" } });
  ctx.idle = true;
  await client.onMessage({ message_id: "2", origin: "cockpit", text: "again" });
  assert.equal(pi.userMessages[1]!.content, wrapCockpit("again"));
  assert.equal(pi.userMessages[1]!.options, undefined);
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
  assert.ok(client.transcript.every((e) => e.role !== "user"));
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

test("read-only tools are not gated", async () => {
  const { client, pi, ctx } = await start();
  assert.equal(await pi.emit("tool_call", { toolName: "read", toolCallId: "c", input: { path: "a" } }, ctx), undefined);
  assert.equal(client.asked.length, 0);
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
