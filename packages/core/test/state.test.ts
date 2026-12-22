import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearState, loadState, saveState, loadConfig, saveConfig, ConfigError } from "../src/state.ts";

const mode = (p: string) => statSync(p).mode & 0o777;
const home = () => mkdtempSync(join(tmpdir(), "swp-"));

test("saveState writes 0600 file in a 0700 dir and loadState reads it", () => {
  const h = home();
  assert.equal(loadState("pi", "conv1", { home: h }), null);
  saveState("pi", "conv1", { remote_session_id: "rs-a", reclaim_token: "tok" }, { home: h });
  const dir = join(h, ".sessionweave", "remote", "pi");
  assert.equal(mode(join(dir, "conv1.json")), 0o600);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(join(h, ".sessionweave", "remote")), 0o700);
  assert.deepEqual(loadState("pi", "conv1", { home: h }), { remote_session_id: "rs-a", reclaim_token: "tok" });
  saveState("pi", "conv1", { remote_session_id: "rs-b", reclaim_token: "t2" }, { home: h });
  assert.equal(loadState("pi", "conv1", { home: h })?.remote_session_id, "rs-b");
  assert.equal(readdirSync(dir).length, 1, "no temp files left");
});

test("conversation ids cannot escape the state dir", () => {
  const h = home();
  saveState("pi", "../../evil", { remote_session_id: "rs-a", reclaim_token: "t" }, { home: h });
  const dir = join(h, ".sessionweave", "remote", "pi");
  assert.equal(readdirSync(dir).length, 1);
  assert.deepEqual(loadState("pi", "../../evil", { home: h })?.remote_session_id, "rs-a");
  assert.throws(() => saveState("../x", "c", { remote_session_id: "rs-a", reclaim_token: "t" }, { home: h }));
});

test("loadState returns null on a corrupt file", () => {
  const h = home();
  const dir = join(h, ".sessionweave", "remote", "pi");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "c.json"), "{nope");
  assert.equal(loadState("pi", "c", { home: h }), null);
});

test("config: env wins over file; file written 0600", () => {
  const h = home();
  assert.throws(() => loadConfig({ home: h, env: {} }), ConfigError);
  saveConfig({ broker_url: "https://b.example", account_token: "swa_file" }, { home: h });
  assert.equal(mode(join(h, ".sessionweave", "remote", "config.json")), 0o600);
  assert.deepEqual(loadConfig({ home: h, env: {} }), { brokerUrl: "https://b.example", accountToken: "swa_file" });
  assert.deepEqual(loadConfig({ home: h, env: { SW_URL: "http://x", SW_ACCOUNT_TOKEN: "swa_env" } }), {
    brokerUrl: "http://x", accountToken: "swa_env",
  });
  assert.deepEqual(loadConfig({ home: h, env: { SW_URL: "http://x" } }), { brokerUrl: "http://x", accountToken: "swa_file" });
});

test("config errors never contain the token", () => {
  const h = home();
  mkdirSync(join(h, ".sessionweave", "remote"), { recursive: true });
  writeFileSync(join(h, ".sessionweave", "remote", "config.json"), '{"account_token":"SECRETVALUE"');
  try { loadConfig({ home: h, env: {} }); assert.fail("should throw"); } catch (e) {
    assert.ok(!String((e as Error).message).includes("SECRETVALUE"));
  }
});

test("clearState removes the file, tolerates a missing one", () => {
  const h = home();
  saveState("pi", "c1", { remote_session_id: "rs-a", reclaim_token: "t" }, { home: h });
  clearState("pi", "c1", { home: h });
  assert.equal(loadState("pi", "c1", { home: h }), null);
  clearState("pi", "c1", { home: h });
});

test("the permissions flag round-trips; absent or non-boolean stays absent", () => {
  const h = home();
  saveState("pi", "a", { remote_session_id: "rs-a", reclaim_token: "t", permissions: false }, { home: h });
  assert.equal(loadState("pi", "a", { home: h })?.permissions, false);
  saveState("pi", "b", { remote_session_id: "rs-a", reclaim_token: "t", permissions: true }, { home: h });
  assert.equal(loadState("pi", "b", { home: h })?.permissions, true);
  saveState("pi", "c", { remote_session_id: "rs-a", reclaim_token: "t" }, { home: h });
  assert.deepEqual(loadState("pi", "c", { home: h }), { remote_session_id: "rs-a", reclaim_token: "t" });
  const dir = join(h, ".sessionweave", "remote", "pi");
  writeFileSync(join(dir, "d.json"), JSON.stringify({ remote_session_id: "rs-a", reclaim_token: "t", permissions: "yes" }));
  assert.equal("permissions" in loadState("pi", "d", { home: h })!, false);
});

test("not configured: the message says exactly what to do; a config written later is read at once (no restart)", () => {
  const h = home();
  try { loadConfig({ home: h, env: {} }); assert.fail("should throw"); } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.match((e as Error).message, /Cockpit → Remote sessions → Connect an agent, paste the line it gives you in a terminal on this machine, then run the command again/);
  }
  saveConfig({ broker_url: "https://b.example", account_token: "swa_late" }, { home: h });
  assert.equal(loadConfig({ home: h, env: {} }).accountToken, "swa_late");
});
