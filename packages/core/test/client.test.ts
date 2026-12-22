import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { RemoteClient, RemoteError, startFailureText, stoppedText, type InboundMessage } from "../src/client.ts";
import { MockBroker } from "./mock-broker.ts";

let b: MockBroker;
before(async () => { b = new MockBroker(); await b.start(); });
after(async () => { await b.stop(); });
const made: RemoteClient[] = [];
beforeEach(() => { for (const c of made.splice(0)) c.close(); b.calls = []; b.wsUrls = []; b.acks = []; b.failNext = null; b.rejectWs = null; b.mutePongs = false; b.dropSockets(); });

const mk = (extra = {}) => { const c = new RemoteClient({ brokerUrl: b.url, accountToken: "swa_acct", transcriptIntervalMs: 60, ...extra }); made.push(c); return c; };
const reg = { runtime: "pi" as const, agentLabel: "pi · box", machine: "box", inbound: true, permissions: true };
const wait = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); }
};

test("register posts the contract body with the account token and returns the registration", async () => {
  const c = mk();
  const r = await c.register({ ...reg, name: "api" });
  assert.equal(r.remoteSessionId, "rs-api");
  assert.equal(r.sessionId, "sess-1");
  assert.equal(r.participantToken, "ptok");
  assert.equal(c.remoteSessionId, "rs-api");
  const call = b.callsTo("POST", "/v1/remote-sessions")[0]!;
  assert.equal(call.auth, "Bearer swa_acct");
  assert.deepEqual(call.body, { name: "api", runtime: "pi", agent_label: "pi · box", machine: "box", inbound: true, permissions: true });
});

test("reclaim token is sent and the persist hook sees the id and the fresh reclaim token", async () => {
  const saved: unknown[] = [];
  const c = mk({ persist: (s: unknown) => saved.push(s) });
  const r = await c.register({ ...reg, reclaimToken: "reclaim-1" });
  assert.equal(b.callsTo("POST", "/v1/remote-sessions")[0]!.body.reclaim_token, "reclaim-1");
  assert.deepEqual(saved, [{ remote_session_id: r.remoteSessionId, reclaim_token: r.reclaimToken }]);
});

test("send accepts to with or without @, uses the participant token and from", async () => {
  const c = mk();
  await c.register(reg);
  assert.deepEqual(await c.send("@rs-bbbb", "hi"), { message_id: "msg_1" });
  await c.send("rs-bbbb", "again");
  const calls = b.callsTo("POST", "/v1/remote-sessions/rs-bbbb/messages");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.auth, "Bearer ptok");
  assert.deepEqual(calls[0]!.body, { text: "hi", from: b.rsid });
});

test("send rejects an invalid target without calling the broker", async () => {
  const c = mk();
  await c.register(reg);
  await assert.rejects(c.send("../etc", "x"), (e: unknown) => e instanceof RemoteError && e.code === "remote_session_id_invalid");
  assert.equal(b.calls.filter((x) => x.path.includes("messages")).length, 0);
});

for (const [status, code] of [[404, "remote_session_not_found"], [409, "remote_session_unreachable"], [429, "rate_limited"]] as const) {
  test(`send surfaces ${code} as a typed error`, async () => {
    const c = mk();
    await c.register(reg);
    b.failNext = { status, code };
    await assert.rejects(c.send("@rs-zzzz", "x"), (e: unknown) =>
      e instanceof RemoteError && e.code === code && e.status === status && /mock/.test(e.message));
  });
}

test("transcript posts are batched, at most one per interval, with participant token", async () => {
  const c = mk();
  await c.register(reg);
  const ps = [];
  for (let i = 0; i < 6; i++) ps.push(c.postTranscript([{ role: "assistant", text: `m${i}` }]));
  await Promise.all(ps);
  const posts = b.callsTo("POST", `/v1/remote-sessions/${b.rsid}/transcript`);
  assert.equal(posts.length, 2);
  assert.equal(posts[0]!.auth, "Bearer ptok");
  assert.deepEqual(posts[1]!.body.entries.map((e: any) => e.text), ["m1", "m2", "m3", "m4", "m5"]);
  assert.equal(typeof posts[0]!.body.entries[0].ts_ms, "number");
  assert.ok(posts[1]!.at - posts[0]!.at >= 55);
});

test("connect receives messages and permission answers, acks them, dedupes replays", async () => {
  const c = mk();
  const r = await c.register(reg);
  const msgs: InboundMessage[] = []; const answers: unknown[] = [];
  await c.connect((m) => { msgs.push(m); }, (a) => { answers.push(a); });
  assert.match(b.wsUrls[0]!, new RegExp(`^/v1/sessions/${r.sessionId}/participants/me/events\\?token=ptok`));
  b.push("remote.message", { message_id: "m1", origin: "cockpit", text: "hello" });
  b.push("remote.message", { message_id: "m1", origin: "cockpit", text: "hello" });
  b.push("remote.message", { message_id: "m2", origin: "peer", from_rsid: "rs-x", from_label: "L", text: "yo" });
  b.push("remote.permission_answer", { request_id: "q1", decision: "allow" });
  await wait(() => answers.length === 1 && msgs.length === 2);
  assert.deepEqual(msgs.map((m) => m.message_id), ["m1", "m2"]);
  assert.deepEqual(answers, [{ request_id: "q1", decision: "allow" }]);
  await wait(() => b.acks.length >= 4);
  c.close();
});

test("reconnects with backoff after a drop within the grace, resuming from the last acked seq", async () => {
  const c = mk({ reconnect: { baseMs: 20, maxMs: 80, graceMs: 5000 } });
  await c.register(reg);
  const msgs: string[] = []; const states: string[] = [];
  await c.connect((m) => { msgs.push(m.text); }, () => {}, { onState: (s) => states.push(s) });
  b.push("remote.message", { message_id: "m1", origin: "cockpit", text: "one" });
  await wait(() => msgs.length === 1 && b.acks.length === 1);
  b.dropSockets();
  await wait(() => b.sockets.length === 1);
  assert.match(b.wsUrls[1]!, new RegExp(`last_acked_seq=${b.acks.at(-1)}$`));
  b.push("remote.message", { message_id: "m2", origin: "cockpit", text: "two" });
  await wait(() => msgs.length === 2);
  assert.deepEqual(states, ["online", "reconnecting", "online"]);
  c.close();
});

test("404 refusals report not_found", async () => {
  const c = mk({ reconnect: { baseMs: 10, maxMs: 20, graceMs: 60_000 } });
  await c.register(reg);
  const reasons: string[] = [];
  await c.connect(() => {}, () => {}, { onExpired: (r) => reasons.push(r) });
  b.rejectWs = 404;
  b.dropSockets();
  await wait(() => reasons.length === 1);
  assert.deepEqual(reasons, ["not_found"]);
});

test("after the grace elapses the client gives up and reports expired", async () => {
  const c = mk({ reconnect: { baseMs: 20, maxMs: 40, graceMs: 300 } });
  await c.register(reg);
  let expired = 0;
  await c.connect(() => {}, () => {}, { onExpired: (r) => { expired++; assert.equal(r, "grace_expired"); } });
  b.rejectWs = 502;
  b.dropSockets();
  await wait(() => expired === 1);
  const attempts = b.wsUrls.length;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(b.wsUrls.length, attempts, "no more attempts after giving up");
  assert.ok(attempts >= 3);
});

test("repeated upgrade refusals (token revoked) expire long before the grace", async () => {
  const reasons: string[] = [];
  const c = mk({ reconnect: { baseMs: 20, maxMs: 40, graceMs: 60_000 } });
  await c.register(reg);
  let expired = 0;
  assert.equal(await c.connect(() => {}, () => {}, { onExpired: (r) => { expired++; reasons.push(r); } }), "connected");
  b.rejectWs = 403;
  b.dropSockets();
  await wait(() => expired === 1);
  assert.deepEqual(reasons, ["refused"]);
  assert.ok(b.wsUrls.length === 4, `1 connect + 3 refusals; attempts ${b.wsUrls.length}`);
});

test("remote.renamed updates the current id (used for from and paths) and the persisted state", async () => {
  const saved: any[] = [];
  const c = mk({ persist: (s: unknown) => saved.push(s) });
  await c.register(reg);
  await c.connect(() => {}, () => {});
  b.push("remote.renamed", { remote_session_id: "rs-newname" });
  await wait(() => c.remoteSessionId === "rs-newname");
  assert.equal(saved.at(-1).remote_session_id, "rs-newname");
  assert.equal(saved.at(-1).reclaim_token, saved[0].reclaim_token);
  await c.send("@rs-q", "x");
  assert.equal(b.callsTo("POST", "/v1/remote-sessions/rs-q/messages")[0]!.body.from, "rs-newname");
  await c.postTranscript([{ role: "user", text: "t" }]);
  assert.equal(b.callsTo("POST", "/v1/remote-sessions/rs-newname/transcript").length, 1);
  c.close();
});

test("askPermission, answerPermission(terminal) and end", async () => {
  const c = mk();
  await c.register(reg);
  await c.askPermission({ request_id: "r1", tool: "Bash", summary: "ls" });
  const ask = b.callsTo("POST", `/v1/remote-sessions/${b.rsid}/permissions`)[0]!;
  assert.equal(ask.auth, "Bearer ptok");
  assert.deepEqual(ask.body, { request_id: "r1", tool: "Bash", summary: "ls" });
  await c.answerPermission("r1", "deny", "terminal");
  const ans = b.callsTo("POST", `/v1/remote-sessions/${b.rsid}/permissions/r1/answer`)[0]!;
  assert.deepEqual(ans.body, { decision: "deny", source: "terminal" });
  b.failNext = { status: 409, code: "permission_answered" };
  await assert.rejects(c.answerPermission("r1", "allow", "terminal"), (e: unknown) => e instanceof RemoteError && e.code === "permission_answered");
  await c.connect(() => {}, () => {});
  await c.postTranscript([{ role: "note", text: "bye" }]);
  await c.end();
  assert.equal(b.callsTo("DELETE", `/v1/remote-sessions/${b.rsid}`).length, 1);
  assert.equal(b.callsTo("DELETE", `/v1/remote-sessions/${b.rsid}`)[0]!.auth, "Bearer ptok");
  assert.ok(b.callsTo("POST", `/v1/remote-sessions/${b.rsid}/transcript`).length >= 1, "pending transcript flushed before end");
});

test("the token never appears in error messages", async () => {
  const c = mk();
  b.failNext = { status: 401, code: "invalid_account_token" };
  await assert.rejects(c.register(reg), (e: unknown) => e instanceof RemoteError && !e.message.includes("swa_acct"));
});

test("calls before register fail clearly", async () => {
  await assert.rejects(mk().send("@rs-a", "x"), /not registered/);
});

test("re-register resets last_acked_seq (broker seq restarts per session)", async () => {
  const c = mk({ reconnect: { baseMs: 20, maxMs: 40, graceMs: 5000 } });
  await c.register(reg);
  await c.connect(() => {}, () => {});
  for (let i = 0; i < 3; i++) b.push("remote.message", { message_id: `s${i}-${Date.now()}`, origin: "cockpit", text: "x" });
  await wait(() => b.acks.length >= 3);
  c.close(); b.dropSockets();
  await c.register(reg);
  await c.connect(() => {}, () => {});
  assert.ok(!/last_acked_seq/.test(b.wsUrls.at(-1)!), b.wsUrls.at(-1));
  b.dropSockets();
  await wait(() => b.sockets.length === 1);
  assert.ok(!/last_acked_seq/.test(b.wsUrls.at(-1)!), "still no stale seq after a reconnect");
});

test("a second connect supersedes the first: one socket, handlers fire once", async () => {
  const c = mk({ reconnect: { baseMs: 20, maxMs: 40, graceMs: 5000 } });
  await c.register(reg);
  const a1: unknown[] = []; const a2: unknown[] = [];
  const first = c.connect(() => {}, (a) => { a1.push(a); });
  assert.equal(await first, "connected");
  assert.equal(await c.connect(() => {}, (a) => { a2.push(a); }), "connected");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(b.sockets.filter((s) => s.readyState === 1).length, 1);
  b.push("remote.permission_answer", { request_id: "q", decision: "allow" });
  await wait(() => a2.length === 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(a2.length, 1);
  assert.equal(a1.length, 0);
  c.close();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(b.sockets.filter((s) => s.readyState === 1).length, 0);
});

test("connect outcomes: superseded, closed, expired; never an unhandled rejection", async () => {
  const seen: unknown[] = [];
  const onRej = (e: unknown) => { seen.push(e); };
  process.on("unhandledRejection", onRej);
  try {
    const c = mk({ reconnect: { baseMs: 20, maxMs: 40, graceMs: 5000 } });
    await c.register(reg);
    b.rejectWs = 502;
    const p1 = c.connect(() => {}, () => {});   // no catch attached anywhere
    await new Promise((r) => setTimeout(r, 60));
    const p2 = c.connect(() => {}, () => {});   // supersedes p1
    await new Promise((r) => setTimeout(r, 60));
    c.close();                                  // closes p2
    assert.equal(await p1, "superseded");
    assert.equal(await p2, "closed");
    assert.equal(c.expired, false);
    assert.equal(c.remoteSessionId, b.rsid);
    // expiry before the first open
    const c2 = mk({ reconnect: { baseMs: 10, maxMs: 20, graceMs: 80 } });
    await c2.register(reg);
    const reasons: string[] = [];
    assert.equal(await c2.connect(() => {}, () => {}, { onExpired: (r) => reasons.push(r) }), "expired");
    assert.deepEqual(reasons, ["grace_expired"]);
    assert.equal(c2.expired, true);
    assert.equal(c2.remoteSessionId, null);
    assert.ok(c2.registration, "registration (reclaim token) stays readable");
    await c2.register({ ...reg, reclaimToken: c2.registration!.reclaimToken });
    assert.equal(c2.expired, false);
    assert.ok(c2.remoteSessionId);
    await new Promise((r) => setTimeout(r, 100));
  } finally { process.off("unhandledRejection", onRej); }
  assert.deepEqual(seen, []);
});

test("heartbeat: a connection whose pongs stop is dropped and re-established", async () => {
  const c = mk({ reconnect: { baseMs: 20, maxMs: 40, graceMs: 5000, pingMs: 50, pongTimeoutMs: 80 } });
  await c.register(reg);
  const states: string[] = [];
  b.mutePongs = true;
  await c.connect(() => {}, () => {}, { onState: (s) => states.push(s) });
  await wait(() => states.includes("reconnecting"), 2000);
  await wait(() => b.wsUrls.length >= 2, 2000);
  assert.ok(b.wsUrls.length >= 2);
});

test("heartbeat: a healthy connection is not dropped", async () => {
  const c = mk({ reconnect: { baseMs: 20, maxMs: 40, graceMs: 5000, pingMs: 40, pongTimeoutMs: 80 } });
  await c.register(reg);
  const states: string[] = [];
  await c.connect(() => {}, () => {}, { onState: (s) => states.push(s) });
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(states, ["online"]);
  assert.equal(b.wsUrls.length, 1);
});

test("a hung broker raises network_error after requestTimeoutMs instead of hanging", async () => {
  const c = mk({ requestTimeoutMs: 150 });
  await c.register({ ...reg, name: "api" });
  b.hang = true;
  try {
    const t0 = Date.now();
    await assert.rejects(c.askPermission({ request_id: "q", tool: "bash", summary: "x" }), (e: any) => e instanceof RemoteError && e.code === "network_error" && /did not answer/.test(e.message));
    assert.ok(Date.now() - t0 < 2000);
  } finally { b.hang = false; }
});

test("register: the previous id goes along as name with the reclaim token (a broker that lost the token grants it by name)", async () => {
  const c = mk();
  await c.register({ ...reg, reclaimToken: "reclaim-1", previousId: "rs-server-b" });
  assert.equal(b.callsTo("POST", "/v1/remote-sessions")[0]!.body.name, "rs-server-b");
  // an explicit name wins over the previous id
  const d = mk();
  await d.register({ ...reg, name: "other", reclaimToken: "reclaim-1", previousId: "rs-server-b" });
  assert.equal(b.callsTo("POST", "/v1/remote-sessions")[1]!.body.name, "other");
  // without a reclaim token the previous id is not used
  const e = mk();
  await e.register({ ...reg, previousId: "rs-server-b" });
  assert.equal("name" in b.callsTo("POST", "/v1/remote-sessions")[2]!.body, false);
});

test("register: a long working-directory label and machine name are cut to the broker's 80 characters", async () => {
  const c = mk();
  await c.register({ ...reg, agentLabel: "pi · " + "d".repeat(200), machine: "m".repeat(200) });
  const body = b.callsTo("POST", "/v1/remote-sessions")[0]!.body;
  assert.equal([...body.agent_label].length, 80);
  assert.ok(body.agent_label.startsWith("pi · ddd"));
  assert.equal([...body.machine].length, 80);
  const d = mk();
  await d.register({ ...reg, agentLabel: "é".repeat(100) });
  assert.equal([...b.callsTo("POST", "/v1/remote-sessions")[1]!.body.agent_label].length, 80);
});

test("remote.sent events reach onSent, are acked and deduplicated; a throwing handler is reported", async () => {
  const c = mk();
  await c.register(reg);
  const sent: unknown[] = []; const errors: unknown[] = [];
  await c.connect(() => {}, () => {}, { onSent: (s) => { sent.push(s); if (s.message_id === "s2") throw new Error("boom"); }, onError: (e) => errors.push(e) });
  b.push("remote.sent", { message_id: "s1", to: "rs-b", to_label: "L", text: "hi" });
  b.push("remote.sent", { message_id: "s1", to: "rs-b", to_label: "L", text: "hi" });
  b.push("remote.sent", { message_id: "s2", to: "rs-b", text: "again" });
  await wait(() => sent.length === 2 && b.acks.length >= 3);
  assert.deepEqual(sent[0], { message_id: "s1", to: "rs-b", to_label: "L", text: "hi" });
  assert.equal(errors.length, 1);
  c.close();
});

for (const [reason, want] of [
  ["remote_session_token_revoked", "token_revoked"], ["remote_session_token_expired", "token_expired"],
  ["remote_session_account_disabled", "account_disabled"], ["remote_session_ended", "removed"],
] as const) {
  test(`close reason ${reason} is final: expired(${want}), no retry`, async () => {
    const c = mk({ reconnect: { baseMs: 10, maxMs: 20, graceMs: 60_000 } });
    await c.register(reg);
    const reasons: string[] = [];
    await c.connect(() => {}, () => {}, { onExpired: (r) => reasons.push(r) });
    b.closeSockets(1000, reason);
    await wait(() => reasons.length === 1);
    assert.deepEqual(reasons, [want]);
    const n = b.wsUrls.length;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(b.wsUrls.length, n, "no retry");
    assert.equal(c.expired, true);
  });
}

test("a plain 1000 close (no remote_session_ reason) is an ordinary drop and reconnects", async () => {
  const c = mk({ reconnect: { baseMs: 10, maxMs: 20, graceMs: 60_000 } });
  await c.register(reg);
  let expired = 0;
  await c.connect(() => {}, () => {}, { onExpired: () => { expired++; } });
  b.closeSockets(1000, "bye");
  await wait(() => b.wsUrls.length === 2);
  assert.equal(expired, 0);
});

test("a 401 on the events upgrade is final at once (token revoked)", async () => {
  const c = mk({ reconnect: { baseMs: 10, maxMs: 20, graceMs: 60_000 } });
  await c.register(reg);
  const reasons: string[] = [];
  await c.connect(() => {}, () => {}, { onExpired: (r) => reasons.push(r) });
  b.rejectWs = 401;
  b.dropSockets();
  await wait(() => reasons.length === 1);
  assert.deepEqual(reasons, ["token_revoked"]);
  assert.equal(b.wsUrls.length, 2, "one connect + one refusal, no more");
});

test("stoppedText / startFailureText give one clear sentence per cause", () => {
  assert.match(stoppedText("token_revoked")!, /^Remote control stopped: this machine's SessionWeave token was revoked or expired\. Get a new line from the Cockpit → Remote sessions → Connect an agent, then run the command again\.$/);
  assert.equal(stoppedText("token_expired"), stoppedText("token_revoked"));
  assert.match(stoppedText("account_disabled")!, /account is disabled/);
  assert.equal(stoppedText("grace_expired"), null);
  assert.match(startFailureText(new RemoteError("remote_session_token_revoked", 401, "x"))!, /^Remote control could not start: this machine's SessionWeave token was revoked or expired\. Get a new line/);
  assert.match(startFailureText(new RemoteError("http_401", 401, "x"))!, /token was revoked or expired/);
  assert.match(startFailureText(new RemoteError("remote_session_account_disabled", 401, "x"))!, /account is disabled/);
  assert.equal(startFailureText(new RemoteError("remote_session_id_taken", 409, "x")), null);
});

test("startFailureText: an old broker (plain 404), an unreachable broker (address, never the token)", () => {
  const old = startFailureText(new RemoteError("http_404", 404, "broker answered 404"), "https://b.example/x?y");
  assert.equal(old, "Remote control could not start: this broker does not support remote sessions (it needs SessionWeave broker 0.40.0 or later). Ask whoever runs it to update it.");
  const down = startFailureText(new RemoteError("network_error", 0, "cannot reach the broker: ECONNREFUSED"), "https://user:secret@b.example:8443/path?t=swa_x")!;
  assert.match(down, /^Remote control could not start: the broker at https:\/\/b\.example:8443 cannot be reached/);
  assert.ok(!down.includes("secret") && !down.includes("swa_x") && !down.includes("/path"));
  assert.match(startFailureText(new RemoteError("network_error", 0, "the broker did not answer within 15000 ms"), "http://b")!, /no answer in time/);
  assert.equal(startFailureText(new RemoteError("remote_session_not_found", 404, "x")), null, "a coded 404 is a real answer");
});

test("a register against an old broker (unknown route, plain 404) throws the http_404 error the text keys on", async () => {
  const c = mk();
  b.failPlain = 404;
  const e = await c.register(reg).catch((x) => x);
  assert.ok(e instanceof RemoteError);
  assert.match(startFailureText(e, b.url) ?? "", /does not support remote sessions/);
});
