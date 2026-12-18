import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ipcCall, startIpcServer } from "../src/ipc.ts";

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
