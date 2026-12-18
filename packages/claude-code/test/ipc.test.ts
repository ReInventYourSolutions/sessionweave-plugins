import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ipcCall, startIpcServer, startIpcServerWithRetry } from "../src/ipc.ts";
import { ensureDir } from "../src/paths.ts";

const dir = () => mkdtempSync(join(tmpdir(), "swip-"));

test("round trip over a 0600 unix socket", async () => {
  const path = join(dir(), "s");
  const srv = await startIpcServer(path, async (req) => req.op === "prompt" ? { action: "block", reason: `got ${req.prompt}` } : { action: "pass" });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(await ipcCall(path, { op: "prompt", session_id: "s", prompt: "hi" }, 2000), { action: "block", reason: "got hi" });
  assert.deepEqual(await ipcCall(path, { op: "mirror", session_id: "s", entries: [] }, 2000), { action: "pass" });
  await srv.close();
});

test("an unreachable or hung server gives null, a throwing handler gives pass", async () => {
  const path = join(dir(), "none");
  assert.equal(await ipcCall(path, { op: "mirror", session_id: "s", entries: [] }, 500), null);
  const p2 = join(dir(), "hang");
  const hang = await startIpcServer(p2, () => new Promise(() => {}));
  assert.equal(await ipcCall(p2, { op: "mirror", session_id: "s", entries: [] }, 100), null);
  await hang.close();
  const p3 = join(dir(), "boom");
  const boom = await startIpcServer(p3, async () => { throw new Error("x"); });
  assert.deepEqual(await ipcCall(p3, { op: "mirror", session_id: "s", entries: [] }, 1000), { action: "pass" });
  await boom.close();
});

test("a stale socket file from a dead process is replaced", async () => {
  const path = join(dir(), "s");
  const a = await startIpcServer(path, async () => ({ action: "pass" }));
  // simulate a crash: the file stays, nobody listens
  (a as any).server.close(); 
  const b = await startIpcServer(path, async () => ({ action: "block", reason: "new" }));
  assert.deepEqual(await ipcCall(path, { op: "mirror", session_id: "s", entries: [] }, 1000), { action: "block", reason: "new" });
  await b.close();
});

test("a missing socket directory is created (0700) before listening: a first run works", async () => {
  const home = dir();
  const sockDir = join(home, ".sessionweave", "remote", "claude");
  const path = join(sockDir, "sock-1");
  const srv = await startIpcServer(path, async () => ({ action: "pass" }), { ensureDir: () => ensureDir({ home }) });
  assert.equal(statSync(sockDir).mode & 0o777, 0o700);
  assert.deepEqual(await ipcCall(path, { op: "mirror", session_id: "s", entries: [] }, 1000), { action: "pass" });
  await srv.close();
});

test("without the hook, listening in a missing directory fails; the retrying starter recovers once it exists", async () => {
  const home = dir();
  const path = join(home, "later", "sock");
  await assert.rejects(startIpcServer(path, async () => ({ action: "pass" })), /ENOENT|EACCES/);
  let calls = 0;
  const srv = await startIpcServerWithRetry(path, async () => ({ action: "pass" }), {
    attempts: 5, delayMs: 5,
    ensureDir: () => { if (++calls === 3) mkdirSync(join(home, "later"), { mode: 0o700 }); },
  });
  assert.ok(calls >= 3);
  assert.deepEqual(await ipcCall(path, { op: "mirror", session_id: "s", entries: [] }, 1000), { action: "pass" });
  await srv!.close();
});

test("the retrying starter gives up quietly (null) after its attempts", async () => {
  const path = join(dir(), "never", "sock");
  const logs: string[] = [];
  const out = await startIpcServerWithRetry(path, async () => ({ action: "pass" }), { attempts: 2, delayMs: 1, ensureDir: () => {}, log: (m) => logs.push(m) });
  assert.equal(out, null);
  assert.ok(logs.some((l) => /hook socket/.test(l)));
});
