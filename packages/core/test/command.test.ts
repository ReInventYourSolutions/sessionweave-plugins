import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCommand } from "../src/command.ts";

test("reserved words are commands, never names", () => {
  assert.deepEqual(parseCommand(""), { action: "on", permissions: true });
  assert.deepEqual(parseCommand("on"), { action: "on", permissions: true });
  assert.deepEqual(parseCommand("START"), { action: "on", permissions: true });
  assert.deepEqual(parseCommand("off"), { action: "off" });
  assert.deepEqual(parseCommand(" stop "), { action: "off" });
  assert.deepEqual(parseCommand("status"), { action: "status" });
  assert.deepEqual(parseCommand("help"), { action: "help" });
  assert.deepEqual(parseCommand("--help"), { action: "help" });
});
test("a name and --no-permissions", () => {
  assert.deepEqual(parseCommand("mine"), { action: "on", name: "mine", permissions: true });
  assert.deepEqual(parseCommand("--no-permissions mine"), { action: "on", name: "mine", permissions: false });
  assert.deepEqual(parseCommand("on mine --no-permissions"), { action: "on", name: "mine", permissions: false });
});
test("an unknown flag, a reserved word as the name or extra words is an error with the usage", () => {
  for (const bad of ["--nope", "-x", "mine --verbose", "mine status", "on help", "a b"]) {
    const r = parseCommand(bad);
    assert.equal(r.action, "error", bad);
    assert.match((r as any).message, /Usage:/);
  }
});
