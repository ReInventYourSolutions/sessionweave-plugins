// Live smoke against a real broker (account mode). Not part of `npm test`.
// Usage: SW_URL=http://127.0.0.1:PORT SW_ACCOUNT_TOKEN=swa_... node scripts/live-smoke.mjs
// Prints step results only, never tokens.
import assert from "node:assert/strict";
import { RemoteClient, wrapCockpit } from "../packages/core/dist/index.js";

const url = process.env.SW_URL;
const acct = process.env.SW_ACCOUNT_TOKEN;
if (!url || !acct) throw new Error("set SW_URL and SW_ACCOUNT_TOKEN");
const step = (m) => console.log(`ok  ${m}`);
const wait = async (cond, what, ms = 8000) => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`); await new Promise((r) => setTimeout(r, 50)); }
};
const rest = async (method, path, body) => {
  const r = await fetch(url + path, { method, headers: { authorization: `Bearer ${acct}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return { status: r.status, json: t ? JSON.parse(t) : null };
};

const saved = [];
const c = new RemoteClient({ brokerUrl: url, accountToken: acct, persist: (s) => saved.push(s), reconnect: { baseMs: 100, maxMs: 500, graceMs: 20000 }, transcriptIntervalMs: 200 });
const msgs = []; const answers = []; const states = [];
const reg = await c.register({ name: "smoke", runtime: "pi", agentLabel: "live-smoke", machine: "smoke-box", inbound: true, permissions: true });
assert.equal(reg.remoteSessionId, "rs-smoke");
step(`register -> ${reg.remoteSessionId}`);

await c.connect((m) => { msgs.push(m); }, (a) => { answers.push(a); }, { onState: (s) => states.push(s) });
step("events websocket connected");
let list = (await rest("GET", "/v1/me/remote-sessions")).json.remote_sessions;
assert.equal(list.find((e) => e.remote_session_id === "rs-smoke").online, true);
step("listed online");

await c.postTranscript([{ role: "user", text: "hello from terminal" }, { role: "assistant", text: "hi" }]);
let tr = (await rest("GET", "/v1/remote-sessions/rs-smoke/transcript?after=0")).json;
assert.deepEqual(tr.entries.map((e) => e.text), ["hello from terminal", "hi"]);
step(`transcript posted and read back (${tr.entries.length} entries)`);

let r = await rest("POST", "/v1/remote-sessions/rs-smoke/messages", { text: "from the cockpit" });
assert.equal(r.status, 202);
await wait(() => msgs.length === 1, "remote.message");
assert.equal(msgs[0].origin, "cockpit");
assert.equal(wrapCockpit(msgs[0].text), "[SessionWeave · from the Cockpit] from the cockpit");
step("cockpit message delivered as remote.message");

await c.askPermission({ request_id: "q1", tool: "Bash", summary: "ls" });
r = await rest("POST", "/v1/remote-sessions/rs-smoke/permissions/q1/answer", { decision: "allow" });
assert.equal(r.status, 200);
await wait(() => answers.length === 1, "remote.permission_answer");
assert.deepEqual(answers[0], { request_id: "q1", decision: "allow" });
await assert.rejects(c.answerPermission("q1", "deny", "terminal"), (e) => e.code === "permission_answered");
step("permission asked, cockpit answer delivered, terminal answer got 409 permission_answered");

r = await rest("PATCH", "/v1/remote-sessions/rs-smoke", { new_id: "smoke2" });
assert.equal(r.status, 200, JSON.stringify(r.json));
await wait(() => c.remoteSessionId === r.json.remote_session_id, "remote.renamed");
const renamed = c.remoteSessionId;
assert.equal(saved.at(-1).remote_session_id, renamed);
step(`rename seen: ${renamed}, state persisted`);

await assert.rejects(c.send("@rs-nobody", "x"), (e) => e.code === "remote_session_not_found");
step("send to unknown id -> remote_session_not_found");

const before = states.length;
c.ws.terminate(); // drop the socket
await wait(() => states.slice(before).join() === "reconnecting,online", "reconnect");
assert.equal(c.remoteSessionId, renamed);
list = (await rest("GET", "/v1/me/remote-sessions")).json.remote_sessions;
assert.equal(list.find((e) => e.remote_session_id === renamed).online, true);
r = await rest("POST", `/v1/remote-sessions/${renamed}/messages`, { text: "after reconnect" });
await wait(() => msgs.length === 2, "message after reconnect");
step(`ws dropped, reconnected inside the grace, same id ${renamed}, message delivered`);

await c.end();
list = (await rest("GET", "/v1/me/remote-sessions")).json.remote_sessions;
assert.equal(list.some((e) => e.remote_session_id === renamed), false);
step("end -> removed from the list");
console.log("LIVE SMOKE PASSED");
