// The life of the pending file: processes that overlap, stop halfway or cannot write.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { writePending } from "../src/pending.ts";
import { broker, Harness } from "./harness.ts";

type Fake = Awaited<ReturnType<typeof broker>>;
const NPX = "npx -y @sessionweave/setup";
const TOKEN_ROUTE = "POST /v1/device-logins/token";
const STOP_AT = new URL("./stop-at.mjs", import.meta.url).href;

async function waiting(b: Fake, h: Harness, extra: string[] = []) {
  return h.run(["login", "--broker", b.url, ...extra]);
}
async function collected(b: Fake, h: Harness, account = "ada", extra: string[] = []) {
  await waiting(b, h, extra);
  b.approve(account);
  return h.run(["login", "--wait"]);
}
const lockFile = (h: Harness) => join(h.dir(), "setup.lock");

/** Replaces one `node:fs` function, for the code under test too, until `run` ends. */
async function failing<T>(name: "writeFileSync" | "renameSync", when: (args: any[]) => boolean, run: () => Promise<T>): Promise<T> {
  const real = fs[name] as (...args: any[]) => unknown;
  (fs as any)[name] = (...args: any[]) => {
    if (when(args)) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
    return real(...args);
  };
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    (fs as any)[name] = real;
    syncBuiltinESMExports();
  }
}

// ---------- C1: processes that overlap ----------

test("two real processes waiting together both end with the approved token kept", async () => {
  const b = await broker();
  const h = new Harness();
  h.clock = Date.now();
  await waiting(b, h);
  b.approve("ada");
  // The first answer (the token) arrives before the second (expired).
  b.delay(TOKEN_ROUTE, 400, 1200);
  const [one, two] = await Promise.all([h.cli(["login", "--wait"]), h.cli(["login", "--wait"])]);
  assert.deepEqual([one.code, two.code], [3, 3], one.err + two.err);
  assert.equal(h.pending().state, "collected");
  assert.equal(h.pending().token, b.tokens[0]!.token);
  assert.equal(b.count(TOKEN_ROUTE), 1);
  assert.deepEqual(b.deletes(), []);
  assert.deepEqual(h.files(), ["pending-login.json"]);
});

test("a request that another process collected meanwhile is not deleted", async () => {
  const b = await broker();
  const h = new Harness();
  await waiting(b, h);
  const t = b.addToken("ada");
  b.onCall = (c) => {
    if (c.path !== "/v1/device-logins/token") return;
    writePending({
      broker_url: b.url, state: "collected", token: t.token, token_id: t.token_id, account_id: t.account_id,
      account_name: "ada", collected_at_ms: h.clock,
    }, h.home);
  };
  b.override(TOKEN_ROUTE, 200, { status: "expired" });
  const r = await h.run(["login", "--wait"]);
  assert.equal(r.code, 3);
  assert.match(r.out, /^Approved for the account "ada"/);
  assert.equal(h.pending().token, t.token);
});

test("a token that cannot be stored because the request changed is revoked, not written over the new one", async () => {
  const b = await broker();
  const h = new Harness();
  await waiting(b, h);
  b.approve("ada");
  const other = { broker_url: b.url, state: "waiting" as const, device_code: "swd_other", user_code: null, verification_url: null, expires_at_ms: 0 };
  b.onCall = (c) => { if (c.path === "/v1/device-logins/token") writePending(other, h.home); };
  const r = await h.run(["login", "--wait"]);
  assert.equal(r.code, 1);
  assert.equal(h.pending().device_code, "swd_other");
  assert.equal(b.tokens[0]!.revoked, true);
});

test("a lock left behind never blocks: a dead process, an old lock, a damaged file", async () => {
  for (const content of [
    JSON.stringify({ pid: 2 ** 22 + 1, at: 1_000_000 }),
    JSON.stringify({ pid: process.pid, at: 1_000_000 - 600_001 }),
    "",
  ]) {
    const b = await broker();
    const h = new Harness();
    await waiting(b, h);
    b.approve("ada");
    writeFileSync(lockFile(h), content);
    utimesSync(lockFile(h), new Date(0), new Date(0));
    const r = await h.run(["login", "--wait"]);
    assert.equal(r.code, 3, content + r.err);
    assert.equal(existsSync(lockFile(h)), false);
  }
});

test("a lock that another running command holds is waited for, then reported", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  for (const argv of [["login", "--wait"], ["login", "--confirm"], ["login", "--reject"], ["login", "--broker", b.url]]) {
    writeFileSync(lockFile(h), JSON.stringify({ pid: process.pid, at: h.clock }));
    const r = await h.run(argv);
    assert.equal(r.code, 1, argv.join(" "));
    assert.match(r.err, /Another SessionWeave setup command is running/);
  }
  assert.equal(h.pending().state, "collected");
  assert.equal(b.tokens[0]!.revoked, false);
});

// ---------- C2: a stop between the steps of --confirm ----------

/** A machine connected with `old`, with an approved token for the same account waiting for --confirm. */
async function replacing() {
  const b = await broker();
  const old = b.addToken("ada");
  const h = new Harness();
  h.clock = Date.now();
  h.save(b.url, old.token);
  await collected(b, h, "ada", ["--replace"]);
  return { b, h, old, fresh: b.tokens[1]! };
}

test("--confirm stopped at any step leaves a working token, which nothing afterwards revokes", async () => {
  const other = await broker();
  const recoveries = [["login", "--reject"], ["login"], ["login", "--broker", "OTHER", "--replace"], ["login", "--confirm"]];
  let steps = 0;
  for (let at = 1; ; at++) {
    let finished = false;
    for (const recovery of recoveries) {
      const { h, old, fresh } = await replacing();
      const stopped = await h.cli(["login", "--confirm"], { STOP_AT: String(at) }, STOP_AT);
      finished = stopped.signal === null;
      const inUse = () => {
        const token = h.config().account_token;
        const found = [old, fresh].find((t) => t.token === token);
        assert.ok(found, `step ${at}: an unknown token is saved`);
        assert.equal(found.revoked, false, `step ${at}, ${recovery.join(" ")}: the token in use was revoked`);
      };
      inUse();
      h.env.SW_URL = undefined;
      await h.run(recovery.map((a) => (a === "OTHER" ? other.url : a)));
      inUse();
    }
    if (finished) break;
    steps = at;
  }
  assert.ok(steps >= 6, `only ${steps} steps were stopped at`);
});

test("a collected token that is already the saved one is never revoked: only the file goes", async () => {
  const other = await broker();
  for (const argv of [["login"], ["login", "--reject"], ["login", "--confirm"], ["login", "--wait"], ["login", "--broker", "OTHER", "--replace"]]) {
    const b = await broker();
    const h = new Harness();
    await collected(b, h);
    const t = b.tokens[0]!;
    h.save(b.url, t.token);
    h.clock += 16 * 60_000;
    const r = await h.run(argv.map((a) => (a === "OTHER" ? other.url : a)));
    assert.deepEqual(b.deletes(), [], argv.join(" "));
    assert.equal(t.revoked, false);
    assert.notEqual(h.pending()?.state, "collected", argv.join(" ") + r.err);
    assert.equal(h.config().account_token, t.token);
  }
});

test("--token-stdin with the collected token itself does not revoke it", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  const t = b.tokens[0]!;
  assert.equal((await h.run(["login", "--token-stdin"], { stdin: t.token })).code, 0);
  assert.equal(t.revoked, false);
  assert.deepEqual(h.files(), ["config.json"]);
});

// ---------- I1: nothing to write to ----------

test("wait does not poll when nothing can be written", async () => {
  const b = await broker();
  const h = new Harness();
  await waiting(b, h);
  b.approve("ada");
  for (const argv of [["login", "--wait"], ["login"]]) {
    const r = await failing("writeFileSync", () => true, () => h.run(argv));
    assert.equal(r.code, 1);
    assert.match(r.err, /^Cannot write .*: ENOSPC\./);
  }
  assert.equal(b.count(TOKEN_ROUTE), 0);
});

test("a token that cannot be written at hand-over is revoked, and that is said", async () => {
  for (const revokes of [true, false]) {
    const b = await broker();
    const h = new Harness();
    await waiting(b, h);
    b.approve("ada");
    let tokenId = "";
    b.onCall = (c) => {
      if (c.method === "DELETE" && !revokes && !tokenId) {
        tokenId = c.path;
        b.fail(`DELETE ${c.path}`, 500, "boom");
      }
    };
    const r = await failing("renameSync", ([, to]) => String(to).endsWith("pending-login.json"), () => h.run(["login", "--wait"]));
    assert.equal(r.code, 1);
    assert.equal(b.tokens[0]!.revoked, revokes);
    assert.match(r.err, /could not be kept \(ENOSPC\)/);
    assert.match(r.err, revokes ? /It was revoked/ : /it still works\. Revoke it in that broker's Cockpit under My broker tokens\./);
    assert.ok(h.files().every((f) => !f.endsWith(".tmp")), h.files().join());
  }
});

test("temporary files left by a stopped write are swept", async () => {
  const b = await broker();
  const h = new Harness();
  await waiting(b, h);
  writeFileSync(join(h.dir(), "pending-login.json.0123456789ab.tmp"), "left");
  await h.run(["login", "--wait", "--timeout", "5"]);
  assert.deepEqual(h.files(), ["pending-login.json"]);
});

test("an expired request says an unused token may be listed", async () => {
  const b = await broker();
  const h = new Harness();
  await waiting(b, h);
  b.expire();
  const r = await h.run(["login", "--wait"]);
  assert.equal(r.err,
    "The request is no longer valid (expired, already used, or the broker restarted). " +
    "If you did approve it, an unused token may be listed in the Cockpit under My broker tokens.\n" +
    `For a new link run: ${NPX} login --broker ${b.url}\n`);
});

// ---------- I2: the broker of a bare login ----------

test("a bare login goes on with the broker of the pending file, waiting or approved", async () => {
  const b = await broker();
  const saved = await broker();
  const h = new Harness();
  h.save(saved.url, saved.addToken("ada").token);
  const first = await waiting(b, h, ["--replace"]);
  const bare = await h.run(["login"]);
  assert.equal(bare.code, 0);
  assert.equal(bare.out, first.out);
  b.approve("ada");
  await h.run(["login", "--wait"]);
  const asked = await h.run(["login"]);
  assert.equal(asked.code, 3);
  assert.match(asked.out, new RegExp(`on the broker "${b.url}"`));
  assert.equal(b.tokens[0]!.revoked, false);
  assert.deepEqual(saved.calls, [], "the saved token stays at home");
});

test("another broker named by --broker or SW_URL drops or revokes the old request, and says so", async () => {
  for (const how of ["flag", "env"]) {
    const one = await broker();
    const two = await broker();
    const h = new Harness();
    const go = () => {
      h.env.SW_URL = how === "env" ? two.url : undefined;
      return h.run(how === "env" ? ["login"] : ["login", "--broker", two.url]);
    };
    await waiting(one, h);
    const dropped = await go();
    assert.ok(dropped.out.startsWith(`The request waiting for "${one.url}" was dropped.\nOpen this link`), dropped.out);

    h.env.SW_URL = undefined;
    await h.run(["login", "--broker", one.url]);
    one.approve("ada");
    await h.run(["login", "--wait"]);
    const revoked = await go();
    assert.ok(revoked.out.startsWith(`The token approved on "${one.url}" was never confirmed: it was revoked.\n`), revoked.out);
    assert.equal(one.tokens[0]!.revoked, true);
  }
});

test("a login hint names the broker unless it is the public one", async () => {
  const b = await broker();
  const h = new Harness();
  h.env.SW_URL = b.url;
  for (const argv of [["login", "--wait"], ["login", "--confirm"], ["status"]]) {
    const r = await h.run(argv);
    assert.match(r.out + r.err, new RegExp(`${NPX} login --broker ${b.url}\n`), argv.join(" "));
  }
  h.env.SW_URL = "https://broker.sessionweave.com/";
  for (const argv of [["login", "--wait"], ["login", "--confirm"]]) {
    assert.match((await h.run(argv)).err, new RegExp(`${NPX} login\n`));
  }
});

// ---------- I3, I4, M3, M4 ----------

test("a refused token from the user leaves the pending file and its token alone", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  const before = h.pending();
  const cockpit = b.addToken("ada", { remote_owner: true });
  for (const [stdin, said] of [[cockpit.token, /Cockpit token/], [`swa_${"z".repeat(30)}`, /refused this token/]] as const) {
    const r = await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin });
    assert.equal(r.code, 1);
    assert.match(r.err, said);
  }
  assert.deepEqual(h.pending(), before);
  assert.deepEqual(b.deletes(), []);
});

test("only denied, expired or an error with a broker code ends a request", async () => {
  for (const [status, body] of [[200, {}], [404, "<html>not found</html>"], [200, { status: "approved" }], [401, "<html>"]] as const) {
    for (const argv of [["login", "--wait", "--timeout", "5"], ["login"]]) {
      const b = await broker();
      const h = new Harness();
      await waiting(b, h);
      b.override(TOKEN_ROUTE, status, body);
      b.override(TOKEN_ROUTE, status, body);
      const r = await h.run(argv);
      assert.equal(r.code, argv.length > 1 ? 4 : 0, `${status} ${argv.join(" ")} ${r.err}`);
      assert.equal(h.pending().state, "waiting");
      assert.equal(b.count("POST /v1/device-logins"), 1);
    }
  }
});

test("--confirm with a token the broker refuses deletes the request and says to log in again", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  b.tokens[0]!.revoked = true;
  const r = await h.run(["login", "--confirm"]);
  assert.equal(r.code, 1);
  assert.equal(r.err,
    "The approved token no longer works: the broker refused it. The previous configuration is unchanged.\n" +
    `Log in again with: ${NPX} login --broker ${b.url}\n`);
  assert.deepEqual(h.files(), []);
});

test("--timeout sleeps what is left and asks once more", async () => {
  const b = await broker();
  const h = new Harness();
  await waiting(b, h);
  // A request takes time on a real clock: 5 seconds no longer fit after the first one.
  b.onCall = () => { h.clock += 10; };
  const start = h.clock;
  const r = await h.run(["login", "--wait", "--timeout", "5"]);
  assert.equal(r.code, 4);
  assert.equal(b.count(TOKEN_ROUTE), 2);
  assert.ok(h.clock - start <= 5_100);
});
