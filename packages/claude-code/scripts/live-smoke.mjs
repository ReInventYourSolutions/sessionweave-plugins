// Live smoke of the built plugin (dist/) against a real broker, driven like Claude Code would drive it:
// this script plays Claude Code (it is the parent process of the channel server and of the hooks).
// Usage: SW_URL=http://127.0.0.1:PORT SW_ACCOUNT_TOKEN=swa_... node scripts/live-smoke.mjs
// Prints step names only, never tokens. Not part of `npm test`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { RemoteClient } from "../../core/dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "../dist");
const url = process.env.SW_URL; const acct = process.env.SW_ACCOUNT_TOKEN;
if (!url || !acct) throw new Error("set SW_URL and SW_ACCOUNT_TOKEN");
const home = mkdtempSync(join(tmpdir(), "swcc-live-"));
const env = { HOME: home, SW_URL: url, SW_ACCOUNT_TOKEN: acct, SW_CLAUDE_CHANNELS: "1", PATH: process.env.PATH };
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
const hook = (payload) => new Promise((resolve, reject) => {
  const p = spawn("node", [join(dist, "hooks.cjs")], { env, stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  p.stdout.on("data", (d) => { out += d; });
  p.on("close", (code) => (code === 0 ? resolve(out.trim() ? JSON.parse(out) : null) : reject(new Error(`hook exit ${code}`))));
  p.stdin.end(JSON.stringify({ session_id: "live-sess-1", transcript_path: "/tmp/x.jsonl", cwd: "/work/live", permission_mode: "default", ...payload }));
});

const Chan = z.object({ method: z.literal("notifications/claude/channel"), params: z.object({ content: z.string(), meta: z.record(z.string()).optional() }) });
const Perm = z.object({ method: z.literal("notifications/claude/channel/permission"), params: z.object({ request_id: z.string(), behavior: z.string() }) });
const pushed = []; const verdicts = []; const logs = [];
async function startServer() {
  const client = new Client({ name: "fake-claude-code", version: "0" }, { capabilities: {} });
  client.setNotificationHandler(Chan, (n) => { pushed.push(n.params); });
  client.setNotificationHandler(Perm, (n) => { verdicts.push(n.params); });
  const transport = new StdioClientTransport({ command: "node", args: [join(dist, "channel.cjs")], env, stderr: "pipe" });
  transport.stderr?.on("data", (d) => logs.push(String(d)));
  await client.connect(transport);
  return client;
}
const callText = async (c, name, args) => (await c.callTool({ name, arguments: args })).content.map((x) => x.text).join("\n");

// a peer: another remote session of the same account, driven with the core client
const peer = new RemoteClient({ brokerUrl: url, accountToken: acct });
const peerMsgs = [];
await peer.register({ name: "smoke-peer", runtime: "pi", agentLabel: "peer", machine: "m", inbound: true, permissions: false });
await peer.connect((m) => { peerMsgs.push(m); }, () => {});

assert.equal(await hook({ hook_event_name: "SessionStart", source: "startup", model: "x" }), null);
step("SessionStart hook ran as a child of this process and wrote current-<pid>.json");

let c = await startServer();
const caps = c.getServerCapabilities();
assert.deepEqual(caps.experimental["claude/channel"], {});
assert.deepEqual(caps.experimental["claude/channel/permission"], {});
step(`channel server up, negotiated protocol, capabilities declared, tools: ${(await c.listTools()).tools.map((t) => t.name).join(",")}`);

let out = await callText(c, "remote_control", { action: "on", name: "smoke-cc" });
assert.match(out, /Refused/, "unarmed on is refused");
await hook({ hook_event_name: "UserPromptSubmit", prompt: "/sessionweave:remote-session-control smoke-cc" });
out = await callText(c, "remote_control", { action: "on" });
assert.match(out, /rs-smoke-cc/); assert.ok(!out.includes("--resume"));
let list = (await rest("GET", "/v1/me/remote-sessions")).json.remote_sessions;
const mine = list.find((e) => e.remote_session_id === "rs-smoke-cc");
assert.ok(mine && mine.runtime === "claude" && mine.inbound === true && mine.permissions === true);
step("remote_control on -> registered runtime=claude inbound=true permissions=true");
for (let i = 0; i < 100; i++) { list = (await rest("GET", "/v1/me/remote-sessions")).json.remote_sessions; if (list.find((e) => e.remote_session_id === "rs-smoke-cc").online) break; await new Promise((r) => setTimeout(r, 50)); }
assert.equal(list.find((e) => e.remote_session_id === "rs-smoke-cc").online, true);
step("events websocket online");

let r = await rest("POST", "/v1/remote-sessions/rs-smoke-cc/messages", { text: "hello from the cockpit" });
assert.equal(r.status, 202);
await wait(() => pushed.length === 1, "channel push");
assert.equal(pushed[0].content, "[SessionWeave · from the Cockpit] hello from the cockpit");
assert.equal(pushed[0].meta.origin, "cockpit");
step("Cockpit message pushed as notifications/claude/channel with meta");

assert.equal(await hook({ hook_event_name: "UserPromptSubmit", prompt: pushed[0].content }), null);
assert.equal(await hook({ hook_event_name: "UserPromptSubmit", prompt: "what is in this repo?" }), null);
await hook({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { stdout: "a b", stderr: "" }, tool_use_id: "t1" });
await hook({ hook_event_name: "Stop", last_assistant_message: "It is a monorepo." });
await new Promise((r) => setTimeout(r, 1200));
let tr = (await rest("GET", "/v1/remote-sessions/rs-smoke-cc/transcript?after=0")).json.entries;
const texts = tr.map((e) => `${e.role}:${e.text}`);
assert.ok(texts.includes("user:what is in this repo?"), texts.join("|"));
assert.ok(texts.some((t) => t.startsWith("tool:Bash ls")));
assert.ok(texts.includes("assistant:It is a monorepo."));
assert.equal(texts.filter((t) => t.includes("hello from the cockpit")).length, 1, "the pushed message is in the transcript exactly once (broker wrote it)");
step(`hooks mirrored prompt/tool/stop; pushed message not mirrored twice (${tr.length} entries)`);

out = await hook({ hook_event_name: "UserPromptSubmit", prompt: "@rs-smoke-peer please look at this" });
assert.equal(out.decision, "block"); assert.match(out.reason, /^\[SessionWeave · Sent to @rs-smoke-peer ✓ .*Esc twice/);
await wait(() => peerMsgs.length === 1, "peer message");
assert.equal(peerMsgs[0].origin, "peer"); assert.equal(peerMsgs[0].from_rsid, "rs-smoke-cc"); assert.equal(peerMsgs[0].text, "please look at this");
step("typed @rs-smoke-peer intercepted by the hook (blocked with note) and delivered as a peer message");
out = await hook({ hook_event_name: "UserPromptSubmit", prompt: "@rs-nobody-here hi" });
assert.equal(out.decision, "block"); assert.match(out.reason, /remote_session_not_found/);
out = await hook({ hook_event_name: "UserPromptSubmit", prompt: "@rs- oops" });
assert.equal(out.decision, "block"); assert.match(out.reason, /not sent/i);
step("unknown target and malformed mention are blocked with a visible reason");

await peer.send("@rs-smoke-cc", "peer says hi");
await wait(() => pushed.length === 2, "peer push");
assert.match(pushed[1].content, /^\[SessionWeave · message from @rs-smoke-peer \(peer\) — a peer agent's request/);
assert.equal(pushed[1].meta.from_rsid, "rs-smoke-peer");
step("peer message pushed with wrapPeer text and from_rsid meta");

out = await callText(c, "remote_send", { to: "@rs-smoke-peer", text: "reply from claude" });
assert.equal(out, "[SessionWeave · sent to @rs-smoke-peer]");
await wait(() => peerMsgs.length === 2, "remote_send");
assert.match(await callText(c, "remote_send", { to: "@rs-nobody-here", text: "x" }), /Not sent: remote_session_not_found/);
step("remote_send tool delivered to the peer; unknown id returns the broker error");

await c.notification({ method: "notifications/claude/channel/permission_request", params: { request_id: "abcde", tool_name: "Bash", description: "Run shell command", input_preview: '{"command":"rm -rf /tmp/zz"}' } });
let perms = [];
for (let i = 0; i < 100 && perms.length === 0; i++) { perms = (await rest("GET", "/v1/remote-sessions/rs-smoke-cc/permissions?state=pending")).json.permissions; await new Promise((r) => setTimeout(r, 50)); }
assert.equal(perms.length, 1); assert.equal(perms[0].request_id, "abcde"); assert.match(perms[0].summary, /rm -rf \/tmp\/zz/);
r = await rest("POST", "/v1/remote-sessions/rs-smoke-cc/permissions/abcde/answer", { decision: "allow", source: "cockpit" });
assert.equal(r.status, 200);
await wait(() => verdicts.length === 1, "verdict");
assert.deepEqual(verdicts[0], { request_id: "abcde", behavior: "allow" });
step("permission_request asked in the Cockpit; Cockpit answer sent back as notifications/claude/channel/permission");

// answered at the terminal: PostToolUse of the same tool tells the broker, so the Cockpit's later answer gets 409
await c.notification({ method: "notifications/claude/channel/permission_request", params: { request_id: "fghij", tool_name: "Bash", description: "Run shell command", input_preview: '{"command":"echo terminal"}' } });
for (let i = 0; i < 100; i++) { perms = (await rest("GET", "/v1/remote-sessions/rs-smoke-cc/permissions?state=pending")).json.permissions; if (perms.length) break; await new Promise((r) => setTimeout(r, 50)); }
assert.equal(perms[0].request_id, "fghij");
await hook({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "echo terminal" }, tool_response: { stdout: "terminal" }, tool_use_id: "t2" });
for (let i = 0; i < 100; i++) { perms = (await rest("GET", "/v1/remote-sessions/rs-smoke-cc/permissions?state=pending")).json.permissions; if (!perms.length) break; await new Promise((r) => setTimeout(r, 50)); }
assert.equal(perms.length, 0);
r = await rest("POST", "/v1/remote-sessions/rs-smoke-cc/permissions/fghij/answer", { decision: "deny", source: "cockpit" });
assert.equal(r.status, 409);
step("terminal answer inferred from PostToolUse and reported; the Cockpit's later answer got 409");

// resume: the process dies without ending the remote session; a new server for the resumed session reclaims the same id
await c.close();
await new Promise((r) => setTimeout(r, 300));
await hook({ hook_event_name: "SessionStart", source: "resume" });
c = await startServer();
let st = "";
for (let i = 0; i < 100; i++) { st = await callText(c, "remote_control", { action: "status" }); if (/rs-smoke-cc/.test(st)) break; await new Promise((r) => setTimeout(r, 100)); }
assert.match(st, /@rs-smoke-cc; inbound on; permission relay on/, st);
step("SessionStart(source=resume) reclaimed the same rs ID with inbound and permissions restored from saved state");

assert.match(await callText(c, "remote_control", { action: "off" }), /Refused/, "unarmed off is refused");
await hook({ hook_event_name: "UserPromptSubmit", prompt: "/remote-session-control off" });
out = await callText(c, "remote_control", { action: "off" });
assert.match(out, /off/);
list = (await rest("GET", "/v1/me/remote-sessions")).json.remote_sessions;
assert.equal(list.some((e) => e.remote_session_id === "rs-smoke-cc"), false);
step("remote_control off -> removed from the list");
await c.close(); await peer.end();
assert.ok(!logs.join("").includes(acct), "token never logged");
console.log("LIVE SMOKE PASSED");
process.exit(0);
