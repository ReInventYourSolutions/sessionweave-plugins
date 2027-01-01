import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { deletePending, readPending, writePending } from "../src/pending.ts";
import { Harness, mode } from "./harness.ts";

const WAITING = {
  broker_url: "https://b.example", state: "waiting" as const, device_code: "swd_abc", user_code: "BCDF-GHJK",
  verification_url: null, expires_at_ms: 5,
};

test("the pending file is written 0600, read back and deleted", async () => {
  const h = new Harness();
  assert.equal(readPending(h.home), null);
  writePending(WAITING, h.home);
  assert.deepEqual(readPending(h.home), WAITING);
  assert.equal(await mode(h.pendingFile()), 0o600);
  assert.equal(await mode(h.dir()), 0o700);
  assert.deepEqual(h.files(), ["pending-login.json"]);
  deletePending(h.home);
  deletePending(h.home);
  assert.deepEqual(h.files(), []);
});

test("a damaged pending file counts as none", () => {
  const h = new Harness();
  mkdirSync(h.dir(), { recursive: true });
  for (const text of ["{", "null", "[]", '{"state":"waiting"}', '{"broker_url":"https://b.example","state":"collected"}']) {
    writeFileSync(h.pendingFile(), text);
    assert.equal(readPending(h.home), null, text);
  }
});
