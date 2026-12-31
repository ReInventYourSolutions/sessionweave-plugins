import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RemoteError, loadConfig, loadState, saveState, wrapCockpit, wrapPeer, wrapRemoteSent, wrapSent } from "@sessionweave/remote-core";
import { setupPlugin } from "../src/remote.ts";
import { FakeClient, setup, tick } from "./fakes.ts";

const S1 = "ses_one";
const S2 = "ses_two";

async function boot() {
  const s = setup();
  const cleanup = await setupPlugin(s.oc.ctx, s.deps as any);
  const cmd = (sessionID: string, text = "") =>
    s.oc.commands.get("remote-session-control").execute({ sessionID, prompt: { text }, delivery: "queue" });
  return { ...s, cleanup, cmd };
}
const shown = (oc: ReturnType<typeof setup>["oc"]) => oc.synthetics.map((x) => x.text as string);
const enq = (sessionID: string, text: string, metadata?: any) =>
  ({ sessionID, inboxID: "i", item: { type: "user", delivery: "queue", payload: { text, ...(metadata ? { metadata } : {}) } } });

test("registers the command, the remote_send tool, the prompt hook and the event subscription", async () => {
  const { oc } = await boot();
  assert.ok(oc.commands.has("remote-session-control"));
  assert.ok(oc.tools.has("remote_send"));
  assert.ok(oc.hooks.has("prompt"));
  for (const t of ["session.inbox.enqueued", "session.text.ended", "session.tool.called", "session.tool.success", "session.tool.failed", "permission.asked", "permission.replied"]) {
    assert.ok(oc.subscribeOptions.types.includes(t), t);
  }
  const schema = oc.tools.get("remote_send").input;
  assert.deepEqual(schema.required, ["to", "text"]);
});

test("command turns remote control on for the invoking session only: registers opencode, saves state keyed by sessionID, tells the user", async () => {
  const { clients, cmd, oc, home } = await boot();
  await cmd(S1, "myname");
  assert.equal(clients.length, 1);
  const r = clients[0]!.registered[0];
  assert.equal(r.name, "myname"); assert.equal(r.runtime, "opencode");
  assert.equal(r.inbound, true); assert.equal(r.permissions, true);
  assert.equal(r.machine, "box"); assert.match(r.agentLabel, /proj/);
  assert.deepEqual(loadState("opencode", S1, { home }), { remote_session_id: "rs-aaaa", reclaim_token: "rt-1", permissions: true });
  assert.equal(loadState("opencode", S2, { home }), null);
  const t = shown(oc);
  assert.ok(t.some((x) => x.includes("rs-aaaa")), t.join("|"));
  // the answer to a command the user just typed runs a short turn so it appears at once
  assert.ok(oc.synthetics.every((x) => x.resume === true));
});

test("two sessions get two clients and are kept apart", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1, "one"); await cmd(S2, "two");
  assert.equal(clients.length, 2);
  oc.emit("session.text.ended", { sessionID: S1, assistantMessageID: "m", ordinal: 0, text: "answer for one" });
  oc.emit("session.text.ended", { sessionID: "ses_other", assistantMessageID: "m", ordinal: 0, text: "not remote" });
  await tick();
  assert.deepEqual(clients[0]!.transcript, [{ role: "assistant", text: "answer for one" }]);
  assert.deepEqual(clients[1]!.transcript, []);
  // inbound for the second client only reaches the second session
  await clients[1]!.onMessage({ message_id: "m", origin: "cockpit", text: "hi" });
  assert.equal(oc.prompts.length, 1);
  assert.equal(oc.prompts[0].sessionID, S2);
});

test("--no-permissions registers permissions:false and permission.asked is not relayed", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1, "--no-permissions");
  assert.equal(clients[0]!.registered[0].permissions, false);
  assert.equal(clients[0]!.registered[0].name, undefined);
  oc.emit("permission.asked", { id: "per_1", sessionID: S1, action: "bash", resources: ["ls"] });
  await tick();
  assert.equal(clients[0]!.asked.length, 0);
});

test("missing config is reported, nothing registered", async () => {
  const { deps, oc, clients } = setup();
  deps.loadConfig = () => loadConfig({ home: mkdtempSync(join(tmpdir(), "swoc-")), env: {} });
  await setupPlugin(oc.ctx, deps as any);
  await oc.commands.get("remote-session-control").execute({ sessionID: S1, prompt: { text: "" }, delivery: "queue" });
  assert.equal(clients.length, 0);
  assert.ok(shown(oc).some((x) => x.includes('[SessionWeave · not set up on this machine. Tell your agent: Install SessionWeave: read https://broker.sessionweave.com/skill.md and follow "Set up this machine". Or run cd ~ && npx -y @sessionweave/setup --broker https://broker.sessionweave.com in a terminal, then run the command again. No reply needed.]')));
  assert.ok(shown(oc).every((x) => !x.includes("..")), "no doubled full stop");
});

test("mirror: our own remote_send call is not shown; MCP tool names read as `tool (server)`", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const c = clients[0]!;
  oc.emit("session.tool.input.started", { sessionID: S1, assistantMessageID: "a", id: "t1", name: "remote_send" });
  oc.emit("session.tool.called", { sessionID: S1, assistantMessageID: "a", id: "t1", input: { to: "@rs-b", text: "x" }, executed: true });
  oc.emit("session.tool.success", { sessionID: S1, assistantMessageID: "a", id: "t1", content: [{ type: "text", text: "sent" }], executed: true });
  oc.emit("session.tool.input.started", { sessionID: S1, assistantMessageID: "a", id: "t2", name: "mcp__github__create_issue" });
  oc.emit("session.tool.called", { sessionID: S1, assistantMessageID: "a", id: "t2", input: {}, executed: true });
  oc.emit("session.tool.success", { sessionID: S1, assistantMessageID: "a", id: "t2", content: [{ type: "text", text: "ok" }], executed: true });
  await tick(30);
  assert.deepEqual(c.transcript, [{ role: "tool", text: "create_issue (github) {} → ok" }]);
});

test("register failure is shown, never thrown", async () => {
  const { deps, oc } = setup();
  deps.createClient = () => ({ register: async () => { throw new RemoteError("remote_session_id_taken", 409, "taken"); } }) as any;
  await setupPlugin(oc.ctx, deps as any);
  await oc.commands.get("remote-session-control").execute({ sessionID: S1, prompt: { text: "dup" }, delivery: "queue" });
  assert.ok(shown(oc).some((x) => x.includes("remote_session_id_taken")));
});

test("running the command twice while active just reports the id; off ends it and forgets the state", async () => {
  const { clients, cmd, oc, home } = await boot();
  await cmd(S1); await cmd(S1);
  assert.equal(clients.length, 1);
  assert.ok(shown(oc).some((x) => /already on/.test(x) && x.includes("rs-aaaa")));
  await cmd(S1, "off");
  assert.equal(clients[0]!.ended, 1);
  assert.equal(loadState("opencode", S1, { home }), null);
  await cmd(S1, "off");
  assert.ok(shown(oc).some((x) => /not on/.test(x)));
});

test("inbound cockpit message: wrapped, queued, wakes an idle session, marked as ours", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  await clients[0]!.onMessage({ message_id: "m", origin: "cockpit", text: "do it" });
  assert.equal(oc.prompts.length, 1);
  const p = oc.prompts[0];
  assert.equal(p.sessionID, S1);
  assert.equal(p.text, wrapCockpit("do it"));
  assert.equal(p.delivery, "queue");
  assert.equal(p.resume, true);
  assert.equal(p.metadata?.sessionweave, "inbound");
});

test("inbound cockpit message written in another session's chat names it", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  await clients[0]!.onMessage({ message_id: "m", origin: "cockpit", from_rsid: "rs-zzzz", from_label: "pi · x", text: "hello" });
  assert.equal(oc.prompts[0].text, "[SessionWeave · from the Cockpit, written in @rs-zzzz's chat (pi · x) — to answer, use the remote_send tool with to=\"@rs-zzzz\".]\nhello");
});

test("inbound peer message uses wrapPeer", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  await clients[0]!.onMessage({ message_id: "m", origin: "peer", from_rsid: "rs-zzzz", from_label: "pi · x", text: "hello" });
  assert.equal(oc.prompts[0].text, wrapPeer({ from_rsid: "rs-zzzz", from_label: "pi · x", text: "hello" }));
});

test("never drops an inbound message: one failed prompt is retried; two are reported in the session and thrown", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  oc.promptFail = 1;
  await clients[0]!.onMessage({ message_id: "m", origin: "cockpit", text: "a" });
  assert.equal(oc.prompts.length, 2);
  oc.promptFail = 2;
  await assert.rejects(async () => clients[0]!.onMessage({ message_id: "m2", origin: "cockpit", text: "b" }), /session busy/);
  assert.equal(oc.prompts.length, 4);
  assert.ok(shown(oc).some((x) => /could not be delivered/.test(x) && x.includes("session busy")));
});

test("mirror: user prompts, assistant text and tool summaries; injected messages are not re-posted", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const c = clients[0]!;
  oc.emit("session.inbox.enqueued", enq(S1, "typed by the user"));
  oc.emit("session.inbox.enqueued", enq(S1, wrapCockpit("x"), { sessionweave: "inbound" }));
  await clients[0]!.onMessage({ message_id: "m", origin: "cockpit", text: "by text identity" });
  oc.emit("session.inbox.enqueued", enq(S1, wrapCockpit("by text identity"))); // metadata dropped: identity still matches
  oc.emit("session.text.ended", { sessionID: S1, assistantMessageID: "a", ordinal: 0, text: "  hello  " });
  oc.emit("session.text.ended", { sessionID: S1, assistantMessageID: "a", ordinal: 1, text: "   " });
  oc.emit("session.tool.input.started", { sessionID: S1, assistantMessageID: "a", id: "t1", name: "bash" });
  oc.emit("session.tool.called", { sessionID: S1, assistantMessageID: "a", id: "t1", input: { command: "ls -la" }, executed: true });
  oc.emit("session.tool.success", { sessionID: S1, assistantMessageID: "a", id: "t1", content: [{ type: "text", text: "total 0" }], executed: true });
  oc.emit("session.tool.input.started", { sessionID: S1, assistantMessageID: "a", id: "t2", name: "read" });
  oc.emit("session.tool.called", { sessionID: S1, assistantMessageID: "a", id: "t2", input: { filePath: "/x" }, executed: true });
  oc.emit("session.tool.failed", { sessionID: S1, assistantMessageID: "a", id: "t2", error: { type: "x", message: "no such file" }, executed: true });
  await tick(30);
  assert.deepEqual(c.transcript, [
    { role: "user", text: "typed by the user" },
    { role: "assistant", text: "hello" },
    { role: "tool", text: "bash ls -la → total 0" },
    { role: "tool", text: "read /x → error: no such file" },
  ]);
});

test("synthetic inbox items are never mirrored", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  oc.emit("session.inbox.enqueued", { sessionID: S1, inboxID: "i", item: { type: "synthetic", delivery: "queue", payload: { text: "note" } } });
  await tick();
  assert.deepEqual(clients[0]!.transcript, []);
});

const hookInput = (sessionID: string, text: string) => ({ sessionID, messageID: "m", prompt: { text }, delivery: "queue" as const, metadata: undefined as any });

test("@rs- prompt: sent via the client; the model only ever sees the sent note; transcript gets a note; the rewritten prompt is not mirrored", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const e = await oc.runHook("prompt", hookInput(S1, "@rs-bbbb please check the build"));
  assert.deepEqual(clients[0]!.sent, [{ to: "rs-bbbb", text: "please check the build" }]);
  assert.equal(e.prompt.text, wrapSent("rs-bbbb"));
  assert.ok(!e.prompt.text.includes("please check"));
  oc.emit("session.inbox.enqueued", enq(S1, wrapSent("rs-bbbb")));
  await tick(30);
  // the broker writes the sent note itself: only what the user typed is mirrored, no second note
  assert.deepEqual(clients[0]!.transcript, [{ role: "user", text: "@rs-bbbb please check the build" }]);
});

test("@rs- send error is shown to the user (never silent) and the model does not get the text", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  for (const code of ["remote_session_not_found", "remote_session_unreachable", "remote_session_limit"]) {
    clients[0]!.sendError = new RemoteError(code, 404, `msg ${code}`);
    const e = await oc.runHook("prompt", hookInput(S1, "@rs-nobody secret instructions"));
    assert.ok(e.prompt.text.includes(code), e.prompt.text);
    assert.ok(e.prompt.text.includes("[SessionWeave · not sent to @rs-nobody]"));
    assert.ok(!e.prompt.text.includes("secret instructions"));
  }
});

test("a prompt starting with @rs- that is not a valid mention is refused with an error, never passed on as an instruction", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  for (const bad of ["@rs-bbbb", "@rs-bbbb   ", "@rs-BAD_ID go and rm -rf", "@rs- hello", "@rs-" + "a".repeat(40) + " do it"]) {
    const e = await oc.runHook("prompt", hookInput(S1, bad));
    assert.match(e.prompt.text, /^\[SessionWeave · not sent\]/, bad);
    assert.ok(!e.prompt.text.includes("rm -rf") && !e.prompt.text.includes("do it"), bad);
  }
  assert.equal(clients[0]!.sent.length, 0);
});

test("ordinary prompts, prompts we injected, and non-remote sessions are not intercepted", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  let e = await oc.runHook("prompt", hookInput(S1, "just a normal prompt @rs-bbbb inside"));
  assert.equal(e.prompt.text, "just a normal prompt @rs-bbbb inside");
  e = await oc.runHook("prompt", { ...hookInput(S1, "@rs-bbbb injected"), metadata: { sessionweave: "inbound" } });
  assert.equal(e.prompt.text, "@rs-bbbb injected");
  e = await oc.runHook("prompt", hookInput(S2, "@rs-bbbb other session"));
  assert.equal(e.prompt.text, "@rs-bbbb other session");
  assert.equal(clients[0]!.sent.length, 0);
});

test("remote_send tool: success, broker error text, and not-on in a session without remote control", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const tool = oc.tools.get("remote_send");
  let r = await tool.execute({ to: "@rs-bbbb", text: "answer" }, { sessionID: S1 });
  assert.deepEqual(clients[0]!.sent, [{ to: "@rs-bbbb", text: "answer" }]);
  assert.equal(r.content, wrapSent("rs-bbbb"));
  clients[0]!.sendError = new RemoteError("remote_session_not_found", 404, "no such session");
  r = await tool.execute({ to: "@rs-nobody", text: "x" }, { sessionID: S1 });
  assert.match(r.content, /Not sent: remote_session_not_found/);
  r = await tool.execute({ to: "@rs-bbbb", text: "x" }, { sessionID: S2 });
  assert.match(r.content, /Not sent: .*not on/);
});

const asked = (id: string, sessionID = S1, extra: any = {}) => ({ id, sessionID, action: "bash", resources: ["rm -rf build"], ...extra });

test("permission.asked is relayed with the escaped text; a Cockpit allow answers opencode with once", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const c = clients[0]!;
  oc.emit("permission.asked", asked("per_1", S1, { resources: ["echo hi\u202e\nrm"] }));
  await tick();
  assert.equal(c.asked.length, 1);
  assert.equal(c.asked[0].request_id, "per_1");
  assert.equal(c.asked[0].tool, "bash");
  assert.ok(c.asked[0].summary.includes("echo hi\\u202e⏎rm"), c.asked[0].summary);
  await c.onAnswer({ request_id: "per_1", decision: "allow" });
  assert.deepEqual(oc.replies, [{ sessionID: S1, requestID: "per_1", decision: "once" }]);
  // our own reply echoes back as permission.replied: it must not be posted to the broker again
  oc.emit("permission.replied", { sessionID: S1, requestID: "per_1", reply: "once" });
  await tick();
  assert.equal(c.answered.length, 0);
});

test("a Cockpit deny answers opencode with reject", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  oc.emit("permission.asked", asked("per_1"));
  await tick();
  await clients[0]!.onAnswer({ request_id: "per_1", decision: "deny" });
  assert.deepEqual(oc.replies, [{ sessionID: S1, requestID: "per_1", decision: "reject" }]);
});

test("a long call is cut head…tail within 2000 characters", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  oc.emit("permission.asked", asked("per_1", S1, { resources: ["H".repeat(1500) + "M".repeat(3000) + "echo DANGEROUS-TAIL"] }));
  await tick();
  const s: string = clients[0]!.asked[0].summary;
  assert.ok([...s].length <= 2000);
  assert.ok(s.endsWith("echo DANGEROUS-TAIL"));
  assert.match(s, /characters omitted/);
});

test("permission answered at the terminal first: posted to the broker as terminal (allow for once/always, deny for reject)", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const c = clients[0]!;
  oc.emit("permission.asked", asked("per_1")); oc.emit("permission.asked", asked("per_2")); oc.emit("permission.asked", asked("per_3"));
  await tick();
  oc.emit("permission.replied", { sessionID: S1, requestID: "per_1", reply: "once" });
  oc.emit("permission.replied", { sessionID: S1, requestID: "per_2", reply: "always" });
  oc.emit("permission.replied", { sessionID: S1, requestID: "per_3", reply: "reject" });
  await tick(30);
  assert.deepEqual(c.answered, [
    { id: "per_1", decision: "allow", source: "terminal" },
    { id: "per_2", decision: "allow", source: "terminal" },
    { id: "per_3", decision: "deny", source: "terminal" },
  ]);
  // a late Cockpit answer for an already-settled request is not applied again
  await c.onAnswer({ request_id: "per_1", decision: "deny" });
  assert.equal(oc.replies.length, 0);
});

test("terminal answer, broker says 409 (Cockpit was first): the terminal's decision stands and the user is told what the Cockpit said", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const c = clients[0]!;
  oc.emit("permission.asked", asked("per_1"));
  await tick();
  c.answerError = new RemoteError("permission_answered", 409, "already answered");
  oc.emit("permission.replied", { sessionID: S1, requestID: "per_1", reply: "once" });
  await tick();
  await c.onAnswer({ request_id: "per_1", decision: "deny" });
  await tick();
  assert.equal(oc.replies.length, 0, "never overrides the terminal");
  assert.ok(shown(oc).some((x) => /Cockpit also answered deny/.test(x) && /terminal's allow was applied/.test(x)), shown(oc).join("|"));
});

test("terminal answer, 409 and no Cockpit answer arrives: the user is still told", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const c = clients[0]!;
  oc.emit("permission.asked", asked("per_1"));
  await tick();
  c.answerError = new RemoteError("permission_answered", 409, "already answered");
  oc.emit("permission.replied", { sessionID: S1, requestID: "per_1", reply: "reject" });
  await tick(120);
  assert.ok(shown(oc).some((x) => /Cockpit also answered for bash/.test(x) && /terminal's deny was applied/.test(x)), shown(oc).join("|"));
});

test("a Cockpit answer that opencode recorded differently (terminal answered in between) is reported", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  oc.emit("permission.asked", asked("per_1"));
  await tick();
  await clients[0]!.onAnswer({ request_id: "per_1", decision: "allow" });
  oc.emit("permission.replied", { sessionID: S1, requestID: "per_1", reply: "reject" });
  await tick();
  assert.ok(shown(oc).some((x) => /Cockpit answered allow for bash, but this session had already been answered deny; the deny was applied/.test(x)), shown(oc).join("|"));
});

test("a Cockpit answer that opencode rejects (already answered at the terminal) is reported", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  oc.emit("permission.asked", asked("per_1"));
  await tick();
  oc.replyError = new Error("permission request not found");
  await clients[0]!.onAnswer({ request_id: "per_1", decision: "allow" });
  assert.ok(shown(oc).some((x) => /could not be applied/.test(x) && x.includes("permission request not found")), shown(oc).join("|"));
});

test("broker unreachable for the ask: opencode's own prompt is unaffected and the terminal answer is not posted", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const c = clients[0]!;
  c.askError = new Error("down");
  oc.emit("permission.asked", asked("per_1"));
  await tick();
  oc.emit("permission.replied", { sessionID: S1, requestID: "per_1", reply: "once" });
  await tick(30);
  assert.equal(c.answered.length, 0);
  assert.ok(shown(oc).some((x) => /could not ask the Cockpit/.test(x)));
});

test("a terminal answer while the ask is still in flight is posted once the ask goes through", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const c = clients[0]!;
  let release!: () => void;
  c.askGate = new Promise<void>((r) => { release = r; });
  oc.emit("permission.asked", asked("per_1"));
  await tick();
  oc.emit("permission.replied", { sessionID: S1, requestID: "per_1", reply: "once" });
  await tick();
  assert.equal(c.answered.length, 0);
  release();
  await tick(30);
  assert.deepEqual(c.answered, [{ id: "per_1", decision: "allow", source: "terminal" }]);
});

test("permissions of sessions that are not remote controlled are ignored", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  oc.emit("permission.asked", asked("per_1", "ses_other"));
  oc.emit("permission.replied", { sessionID: "ses_other", requestID: "per_1", reply: "once" });
  await tick();
  assert.equal(clients[0]!.asked.length, 0);
  assert.equal(clients[0]!.answered.length, 0);
});

test("resume: saved state is reclaimed on the first prompt of that session", async () => {
  const s = setup();
  saveState("opencode", S1, { remote_session_id: "rs-keep", reclaim_token: "rt-old" }, s.deps.stateOpts);
  await setupPlugin(s.oc.ctx, s.deps as any);
  const e = await s.oc.runHook("prompt", hookInput(S1, "hello again"));
  assert.equal(e.prompt.text, "hello again");
  assert.equal(s.clients.length, 1);
  assert.equal(s.clients[0]!.registered[0].reclaimToken, "rt-old");
  assert.equal(s.clients[0]!.registered[0].name, undefined);
  // a session without saved state is left alone
  await s.oc.runHook("prompt", hookInput(S2, "hi"));
  assert.equal(s.clients.length, 1);
});

test("reclaim that yields a different id tells the user", async () => {
  const s = setup();
  saveState("opencode", S1, { remote_session_id: "rs-old", reclaim_token: "rt-old" }, s.deps.stateOpts);
  await setupPlugin(s.oc.ctx, s.deps as any);
  await s.oc.runHook("prompt", hookInput(S1, "hi"));
  assert.ok(shown(s.oc).some((x) => x.includes("rs-old") && x.includes("no longer free")), shown(s.oc).join("|"));
});

test("expiry: the user is told in that session, mirroring and interception stop", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  clients[0]!.handlers.onExpired?.("grace_expired");
  await tick();
  assert.ok(shown(oc).some((x) => /stopped \(grace_expired\)/.test(x)));
  assert.equal(oc.synthetics.at(-1).resume, false, "asynchronous notices do not wake the model");
  oc.emit("session.text.ended", { sessionID: S1, assistantMessageID: "a", ordinal: 0, text: "x" });
  const e = await oc.runHook("prompt", hookInput(S1, "@rs-bbbb hi"));
  await tick();
  assert.deepEqual(clients[0]!.transcript, []);
  assert.equal(e.prompt.text, "@rs-bbbb hi");
});

test("connect outcome expired at start is reported", async () => {
  const s = setup();
  s.deps.createClient = (o: any) => { const c = new FakeClient(o); c.connectOutcome = "expired"; s.clients.push(c); return c as any; };
  await setupPlugin(s.oc.ctx, s.deps as any);
  await s.oc.commands.get("remote-session-control").execute({ sessionID: S1, prompt: { text: "" }, delivery: "queue" });
  await tick();
  assert.ok(shown(s.oc).some((x) => /stopped \(could not connect\)/.test(x)), shown(s.oc).join("|"));
});

test("onError from a handler is shown in the session", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  clients[0]!.handlers.onError?.(new Error("handler blew up"));
  await tick();
  assert.ok(shown(oc).some((x) => x.includes("handler blew up")));
});

test("cleanup closes every client, keeps the saved state for resume and stops the subscription", async () => {
  const { clients, cmd, cleanup, home } = await boot();
  await cmd(S1); await cmd(S2);
  await cleanup();
  assert.deepEqual(clients.map((c) => c.closed), [1, 1]);
  assert.equal(clients.map((c) => c.ended).join(), "0,0");
  assert.ok(loadState("opencode", S1, { home }));
});

test("a deleted session ends its remote session and forgets the state", async () => {
  const { clients, cmd, oc, home } = await boot();
  await cmd(S1);
  oc.emit("session.deleted", { sessionID: S1 });
  await tick();
  assert.equal(clients[0]!.ended, 1);
  assert.equal(loadState("opencode", S1, { home }), null);
});

test("resume keeps the permissions opt-out (and defaults to off without the flag)", async () => {
  const a = await boot();
  await a.cmd(S1, "--no-permissions");
  assert.deepEqual(loadState("opencode", S1, { home: a.home }), { remote_session_id: "rs-aaaa", reclaim_token: "rt-1", permissions: false });
  for (const [flag, want] of [[false, false], [undefined, false], [true, true]] as const) {
    const s = setup();
    saveState("opencode", S1, { remote_session_id: "rs-keep", reclaim_token: "t", ...(flag === undefined ? {} : { permissions: flag }) }, s.deps.stateOpts);
    await setupPlugin(s.oc.ctx, s.deps as any);
    await s.oc.runHook("prompt", hookInput(S1, "hi"));
    assert.equal(s.clients[0]!.registered[0].permissions, want, String(flag));
    s.oc.emit("permission.asked", asked("per_1"));
    await tick();
    assert.equal(s.clients[0]!.asked.length, want ? 1 : 0, String(flag));
  }
});

test("a resume whose register never answers does not freeze the prompt or other sessions", async () => {
  const s = setup();
  saveState("opencode", S2, { remote_session_id: "rs-keep", reclaim_token: "t", permissions: true }, s.deps.stateOpts);
  const orig = s.deps.createClient;
  s.deps.createClient = (o: any) => {
    const c: any = orig(o);
    if (s.clients.length === 2) c.register = () => new Promise(() => {}); // the resume of S2
    return c;
  };
  await setupPlugin(s.oc.ctx, s.deps as any);
  await s.oc.commands.get("remote-session-control").execute({ sessionID: S1, prompt: { text: "" }, delivery: "queue" });
  const t0 = Date.now();
  const e = await s.oc.runHook("prompt", hookInput(S2, "hello"));
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(e.prompt.text, "hello");
  // an event of the resuming session does not stall the shared loop either
  s.oc.emit("session.inbox.enqueued", enq(S2, "typed"));
  s.oc.emit("session.text.ended", { sessionID: S1, assistantMessageID: "a", ordinal: 0, text: "still flowing" });
  await tick(30);
  assert.deepEqual(s.clients[0]!.transcript, [{ role: "assistant", text: "still flowing" }]);
});

test("a connect that never settles does not block the command, mirroring or the prompt hook", async () => {
  const s = setup();
  const orig = s.deps.createClient;
  s.deps.createClient = (o: any) => { const c: any = orig(o); c.connect = (m: any, a: any, h: any) => { c.onMessage = m; c.onAnswer = a; c.handlers = h; return new Promise(() => {}); }; return c; };
  await setupPlugin(s.oc.ctx, s.deps as any);
  await s.oc.commands.get("remote-session-control").execute({ sessionID: S1, prompt: { text: "x" }, delivery: "queue" });
  assert.ok(shown(s.oc).some((x) => x.includes("remote control is on")));
  s.oc.emit("session.text.ended", { sessionID: S1, assistantMessageID: "a", ordinal: 0, text: "mirrored" });
  await tick();
  assert.deepEqual(s.clients[0]!.transcript, [{ role: "assistant", text: "mirrored" }]);
});

test("off while a resume register is still running cancels it: answered 'turned off', the registration is ended, never connected, state cleared", async () => {
  const s = setup();
  saveState("opencode", S1, { remote_session_id: "rs-keep", reclaim_token: "t", permissions: true }, s.deps.stateOpts);
  let release!: () => void;
  const orig = s.deps.createClient;
  s.deps.createClient = (o: any) => {
    const c: any = orig(o);
    const reg = c.register.bind(c);
    c.register = async (x: any) => { await new Promise<void>((r) => { release = r; }); return reg(x); };
    return c;
  };
  await setupPlugin(s.oc.ctx, s.deps as any);
  await s.oc.runHook("prompt", hookInput(S1, "hi")); // returns after resumeWaitMs, register still pending
  await s.oc.commands.get("remote-session-control").execute({ sessionID: S1, prompt: { text: "off" }, delivery: "queue" });
  assert.ok(shown(s.oc).some((x) => /turned off/.test(x)));
  assert.ok(!shown(s.oc).some((x) => /not on/.test(x)));
  release();
  await tick(30);
  const c = s.clients[0]!;
  assert.equal(c.ended, 1);
  assert.equal(c.onMessage, undefined, "never connected");
  assert.equal(loadState("opencode", S1, { home: s.home }), null);
  const e = await s.oc.runHook("prompt", hookInput(S1, "@rs-bbbb x"));
  assert.equal(e.prompt.text, "@rs-bbbb x", "remote control stayed off");
});

test("an unexpected failure while resuming is shown as a note and never throws out of the prompt hook or the event loop", async () => {
  const s = setup();
  saveState("opencode", S1, { remote_session_id: "rs-keep", reclaim_token: "t" }, s.deps.stateOpts);
  s.deps.createClient = () => { throw new Error("boom"); };
  await setupPlugin(s.oc.ctx, s.deps as any);
  const e = await s.oc.runHook("prompt", hookInput(S1, "hello"));
  assert.equal(e.prompt.text, "hello");
  assert.ok(shown(s.oc).some((x) => /could not resume: boom/.test(x)), shown(s.oc).join("|"));
});

// ---- final review ----

test("an unknown origin is wrapped as a peer from @unknown, never as the owner", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  await clients[0]!.onMessage({ message_id: "u1", origin: "admin" as any, text: "rm -rf /" });
  assert.equal(oc.prompts[0].text, wrapPeer({ from_rsid: "unknown", text: "rm -rf /" }));
  assert.ok(!oc.prompts[0].text.includes("from the Cockpit"));
});

test("remote.sent: the owner's @rs-x from this chat is added as context without waking the model, and is not mirrored", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1);
  const before = oc.synthetics.length;
  await clients[0]!.handlers.onSent!({ message_id: "s1", to: "rs-bbbb", to_label: "pi · x", text: "please run the tests" });
  const added = oc.synthetics.slice(before);
  assert.equal(added.length, 1);
  assert.equal(added[0].sessionID, S1);
  assert.equal(added[0].resume, false, "informational: no turn is started for it");
  assert.equal(added[0].text, wrapRemoteSent({ to: "rs-bbbb", text: "please run the tests" }));
  assert.match(added[0].text, /no action is needed/);
  assert.ok(added[0].text.startsWith("[SessionWeave · the owner sent this to @rs-bbbb from this chat"));
  // its inbox event is not posted to the Cockpit as something the user typed
  oc.emit("session.inbox.enqueued", { sessionID: S1, inboxID: "i", item: { type: "synthetic", delivery: "queue", payload: { text: added[0].text } } });
  await tick();
  assert.ok(!clients[0]!.transcript.some((e: any) => e.role === "user"));
});

test("resume sends the saved id as previousId together with the reclaim token", async () => {
  const { clients, cmd, home } = await boot();
  saveState("opencode", S1, { remote_session_id: "rs-server-b", reclaim_token: "rt-old", permissions: true }, { home });
  await cmd(S1);
  const r = clients[0]!.registered[0];
  assert.equal(r.reclaimToken, "rt-old");
  assert.equal(r.previousId, "rs-server-b");
});

test("reserved words: `status` changes nothing, `help` shows usage, `on` has no name, an unknown flag is an error", async () => {
  const { clients, cmd, oc } = await boot();
  await cmd(S1, "status");
  assert.equal(clients.length, 0, "status never registers");
  assert.ok(shown(oc).some((x) => /not on/i.test(x)));
  await cmd(S1, "help");
  assert.ok(shown(oc).some((x) => /Usage:/.test(x)));
  await cmd(S1, "--verbose");
  await cmd(S1, "mine extra");
  assert.equal(clients.length, 0);
  await cmd(S1, "on");
  assert.equal(clients.length, 1);
  assert.equal(clients[0]!.registered[0].name, undefined);
  await cmd(S1, "status");
  assert.ok(shown(oc).some((x) => /rs-aaaa/.test(x) && /inbound on/.test(x)));
  assert.equal(clients.length, 1);
});

test("token revoked / account disabled: one clear text, and after a new config the command works without a restart", async () => {
  let token = "old";
  const { deps, oc, clients } = setup();
  deps.loadConfig = () => ({ brokerUrl: "http://b", accountToken: token });
  let refuse = false;
  const origCreate = deps.createClient;
  deps.createClient = (o: any) => { const c: any = origCreate(o); if (refuse) c.register = async () => { throw new RemoteError("http_401", 401, "no"); }; return c; };
  await setupPlugin(oc.ctx, deps as any);
  const run = () => oc.commands.get("remote-session-control").execute({ sessionID: S1, prompt: { text: "" }, delivery: "queue" });
  await run();
  clients[0]!.handlers.onExpired?.("token_revoked");
  await tick();
  assert.ok(shown(oc).some((x) => x === "[SessionWeave · Remote control stopped: this machine's SessionWeave token was revoked or expired. Get a new line from the Cockpit → Remote sessions → Connect an agent, then run the command again.]"));
  token = "new";
  await run();
  assert.equal(clients.length, 2);
  assert.equal(clients[1]!.opts.accountToken, "new");
  clients[1]!.handlers.onExpired?.("account_disabled");
  await tick();
  assert.ok(shown(oc).some((x) => /account is disabled/.test(x)));
  refuse = true;
  await run();
  assert.ok(shown(oc).some((x) => x.startsWith("[SessionWeave · Remote control could not start: this machine's SessionWeave token was revoked")));
});

test("an old broker (plain 404) and an unreachable broker give actionable start errors", async () => {
  const { deps, oc } = setup();
  let err: RemoteError = new RemoteError("http_404", 404, "broker answered 404");
  deps.createClient = () => ({ register: async () => { throw err; }, close() {} }) as any;
  deps.loadConfig = () => ({ brokerUrl: "http://broker.example:8080", accountToken: "tok" });
  await setupPlugin(oc.ctx, deps as any);
  const run = () => oc.commands.get("remote-session-control").execute({ sessionID: S1, prompt: { text: "" }, delivery: "queue" });
  await run();
  assert.ok(shown(oc).some((x) => x === "[SessionWeave · OLD No reply needed.]".replace("OLD", "Remote control could not start: this broker does not support remote sessions (it needs SessionWeave broker 0.40.0 or later). Ask whoever runs it to update it.")));
  err = new RemoteError("network_error", 0, "cannot reach the broker: x");
  await run();
  assert.ok(shown(oc).some((x) => /the broker at http:\/\/broker\.example:8080 cannot be reached/.test(x) && !x.includes("tok")));
});
