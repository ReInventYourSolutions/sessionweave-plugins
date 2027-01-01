// The life of the pending file: processes that overlap, stop halfway or cannot write.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname } from "node:os";
import { join } from "node:path";
import { writePending } from "../src/pending.ts";
import { broker, Harness } from "./harness.ts";

type Fake = Awaited<ReturnType<typeof broker>>;
const NPX = "cd ~ && npx -y @sessionweave/setup";
const TOKEN_ROUTE = "POST /v1/device-logins/token";
const STOP_AT = new URL("./stop-at.mjs", import.meta.url).href;
const FAST = new URL("./fast-timers.mjs", import.meta.url).href;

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
    JSON.stringify({ pid: 2 ** 22 + 1, host: "test-host", at: 1_000_000 }),
    JSON.stringify({ pid: process.ppid, host: "test-host", at: 1_000_000 - 600_001 }),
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
    writeFileSync(lockFile(h), JSON.stringify({ pid: process.ppid, host: "test-host", at: h.clock }));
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
  h.hostname = hostname();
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
  assert.equal((await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: t.token })).code, 0);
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
  for (const name of ["pending-login.json", "config.json"]) {
    writeFileSync(join(h.dir(), `${name}.0123456789ab.tmp`), "left");
    utimesSync(join(h.dir(), `${name}.0123456789ab.tmp`), new Date(0), new Date(0));
    writeFileSync(join(h.dir(), `${name}.ba9876543210.tmp`), "being written");
  }
  await h.run(["login", "--wait", "--timeout", "5"]);
  assert.deepEqual(h.files(), ["config.json.ba9876543210.tmp", "pending-login.json", "pending-login.json.ba9876543210.tmp"]);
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
    assert.ok(dropped.out.startsWith(`The request waiting for "${one.url}" was dropped.\nBroker: ${two.url}. `), dropped.out);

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

// ---------- S1: the broker asked about is the broker used ----------

/** A request for `b`, as another command would leave it. An `expired` one is over at the broker. */
function pendingFor(b: Fake, h: Harness, expired = false): void {
  writePending({
    broker_url: b.url, state: "waiting", device_code: expired ? "swd_gone" : "swd_another", user_code: null,
    verification_url: `${b.url}/c`, expires_at_ms: h.clock + 900_000,
  }, h.home);
}

test("in a terminal, the pasted token goes to the broker of the question, though the pending file is gone by then", async () => {
  const asked = await broker();
  asked.info.device_login = false;
  const saved = await broker();
  const h = new Harness();
  h.save(saved.url, saved.addToken("ada").token);
  // The bare run resolves to this request's broker; it turns out to be over, and its file goes.
  pendingFor(asked, h, true);
  const t = asked.addToken("lin");
  const r = await h.run([], { isTTY: true, stdin: `y\n${t.token}\n` });
  assert.equal(r.code, 0, r.err);
  assert.ok(r.err.includes(`Paste the token for "${asked.url}" (it stays hidden): `), r.err);
  assert.equal(h.config().broker_url, asked.url);
  assert.ok(saved.calls.every((c) => c.token !== t.token), "the pasted token went to another broker");
  assert.equal((r.out.match(/Replace it\?/g) ?? []).length, 1, "no question is asked twice");
});

test("in a terminal, a pending file that changes during a question does not change the broker", async () => {
  for (const question of ["(it stays hidden)", "Replace it?", "Account name:"]) {
    const asked = await broker();
    const changed = await broker();
    const h = new Harness();
    pendingFor(asked, h, true);
    const t = asked.addToken("lin");
    let stdin: string;
    if (question === "(it stays hidden)") {
      asked.info.device_login = false;
      stdin = `${t.token}\n`;
    } else if (question === "Replace it?") {
      h.save("http://127.0.0.1:1", `swa_${"o".repeat(30)}`);
      asked.info.device_login = false;
      stdin = `y\n${t.token}\n`;
    } else {
      asked.info.login_url = null;
      asked.autoApprove = true;
      stdin = "lin\ny\n";
    }
    h.onWrite = (text) => { if (text.includes(question)) pendingFor(changed, h); };
    const r = await h.run([], { isTTY: true, stdin });
    assert.equal(r.code, 0, `${question}: ${r.out}${r.err}`);
    assert.equal(h.config().broker_url, asked.url, question);
    assert.ok(changed.calls.every((c) => c.token === null && c.path !== "/v1/device-logins"), question);
  }
});

test("in a terminal, the yes or no about an account is not used for another token", async () => {
  for (const answer of ["y\n", "n\n"]) {
    const b = await broker();
    const h = new Harness();
    await collected(b, h);
    const other = b.addToken("eve");
    h.onWrite = (text) => {
      if (!text.includes("yours?")) return;
      writePending({
        broker_url: b.url, state: "collected", token: other.token, token_id: other.token_id, account_id: other.account_id,
        account_name: "eve", collected_at_ms: h.clock,
      }, h.home);
    };
    h.env.SW_URL = b.url;
    const r = await h.run([], { isTTY: true, stdin: answer });
    assert.equal(r.code, 1, answer);
    assert.equal(existsSync(h.configFile()), false);
    assert.equal(other.revoked, false);
  }
});

test("the token prompt names the destination", async () => {
  const b = await broker();
  const h = new Harness();
  const t = b.addToken("ada");
  const r = await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: `${t.token}\r`, isTTY: true });
  assert.ok(r.err.startsWith(`Paste the token for "${b.url}" (it stays hidden): `), r.err);
});

test("--token-stdin without a terminal says where the token goes when no broker was named", async () => {
  const b = await broker();
  const elsewhere = await broker();
  const h = new Harness();
  const t = b.addToken("ada");
  h.save(b.url, t.token);
  let printed = "";
  let printedAtSend = "";
  h.onWrite = (text) => {
    printed += text;
    // While the token is being read and sent, a request appears: the broker is already settled.
    if (text.includes("will be sent")) pendingFor(elsewhere, h);
  };
  b.onCall = () => { printedAtSend ||= printed; };
  const r = await h.run(["login", "--token-stdin"], { stdin: t.token });
  assert.equal(r.code, 0, r.err);
  assert.ok(printedAtSend.includes(`The token will be sent to the broker "${b.url}".`), printedAtSend);
  assert.equal(elsewhere.calls.length, 0);

  h.env.SW_URL = b.url;
  assert.doesNotMatch((await h.run(["login", "--token-stdin"], { stdin: t.token })).out, /will be sent/);
  h.env.SW_URL = undefined;
  assert.doesNotMatch((await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: t.token })).out, /will be sent/);
});

// ---------- S2: a token the user supplies never takes its destination from the pending request ----------

test("--token-stdin refuses, before reading, when a request for another broker is in progress", async () => {
  for (const state of ["waiting", "collected"]) {
    for (const isTTY of [false, true]) {
      const saved = await broker();
      const other = await broker();
      const h = new Harness();
      const t = saved.addToken("ada");
      h.save(saved.url, t.token);
      if (state === "waiting") await waiting(other, h, ["--replace"]);
      else await collected(other, h, "ada", ["--replace"]);
      const before = fs.readFileSync(h.pendingFile(), "utf8");
      const calls = [saved.calls.length, other.calls.length];
      const r = await h.run(["login", "--token-stdin"], { stdin: t.token, isTTY });
      assert.equal(r.code, 2, r.out + r.err);
      assert.equal(r.err, [
        "A login is in progress for another broker than the one this token would go to. Nothing was read or sent. Say which broker the token is for:",
        `  ${NPX} login --broker ${saved.url} --token-stdin`,
        `  ${NPX} login --broker ${other.url} --replace --token-stdin`,
        "",
      ].join("\n"));
      assert.equal(r.out, "");
      assert.equal(h.stdin.readableDidRead, false, "the token was read");
      assert.deepEqual([saved.calls.length, other.calls.length], calls);
      assert.equal(fs.readFileSync(h.pendingFile(), "utf8"), before);
    }
  }
});

test("with nothing saved, a request for another broker than the public one is refused the same way", async () => {
  const b = await broker();
  const h = new Harness();
  await waiting(b, h);
  const r = await h.run(["login", "--token-stdin"], { stdin: `swa_${"a".repeat(30)}` });
  assert.equal(r.code, 2);
  assert.match(r.err, /--broker https:\/\/broker\.sessionweave\.com --token-stdin\n/);
  assert.match(r.err, new RegExp(`--broker ${b.url} --token-stdin\\n`));
});

test("--token-stdin with --broker or SW_URL goes there, and says what happens to the other request", async () => {
  for (const how of ["flag", "env"]) {
    const saved = await broker();
    const other = await broker();
    const h = new Harness();
    h.save(saved.url, saved.addToken("ada").token);
    await collected(other, h, "ada", ["--replace"]);
    const t = saved.addToken("ada");
    if (how === "env") h.env.SW_URL = saved.url;
    const r = await h.run(how === "env" ? ["login", "--token-stdin"] : ["login", "--broker", saved.url, "--token-stdin"], { stdin: t.token });
    assert.equal(r.code, 0, r.err);
    assert.equal(h.config().account_token, t.token);
    assert.equal(other.tokens[0]!.revoked, true);
    assert.ok(r.out.includes(`The token approved on "${other.url}" was never confirmed: it was revoked.\n`), r.out);
    assert.ok(other.calls.every((c) => c.token !== t.token));
  }
  const saved = await broker();
  const other = await broker();
  const h = new Harness();
  await waiting(other, h);
  const t = saved.addToken("ada");
  const r = await h.run(["login", "--broker", saved.url, "--token-stdin"], { stdin: t.token });
  assert.ok(r.out.includes(`The request waiting for "${other.url}" was dropped.\n`), r.out);
});

test("in a terminal, the broker just asked about is carried to the token, without another question", async () => {
  const saved = await broker();
  const other = await broker();
  const h = new Harness();
  h.save(saved.url, saved.addToken("ada").token);
  pendingFor(other, h, true);
  other.info.device_login = false;
  const t = other.addToken("lin");
  const r = await h.run([], { isTTY: true, stdin: `y\n${t.token}\n` });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(h.config().account_token, t.token);
  assert.ok(saved.calls.every((c) => c.token !== t.token));
});

// ---------- round 2: the lock ----------

test("a lock that cannot be read never spins: it is reported by its path, and taken over once old", async () => {
  for (const kind of ["mode 000", "dangling link"]) {
    const b = await broker();
    const h = new Harness();
    await waiting(b, h);
    const plant = () => {
      if (kind === "mode 000") writeFileSync(lockFile(h), "x", { mode: 0o000 });
      else fs.symlinkSync(join(h.home, "nowhere"), lockFile(h));
    };
    plant();
    const fresh = await h.cli(["login", "--wait", "--timeout", "5"], {}, FAST);
    assert.equal(fresh.signal, null, `${kind}: the command did not end`);
    assert.equal(fresh.code, 1, kind);
    assert.ok(fresh.err.includes(`delete "${lockFile(h)}"`), fresh.err);

    fs.lutimesSync(lockFile(h), new Date(0), new Date(0));
    const old = await h.cli(["login", "--wait", "--timeout", "5"], {}, FAST);
    assert.equal(old.code, 4, `${kind}: ${old.err}`);
    assert.equal(fs.existsSync(lockFile(h)), false);
  }
});

test("a lock is judged by the host that wrote it", async () => {
  const b = await broker();
  const h = new Harness();
  await waiting(b, h);
  const dead = 2 ** 22 + 1;
  const with_ = async (lock: object) => {
    writeFileSync(lockFile(h), JSON.stringify(lock));
    return (await h.run(["login", "--wait", "--timeout", "5"])).code;
  };
  // Another host: its pid says nothing here, only the age does.
  assert.equal(await with_({ pid: dead, host: "other-host", at: h.clock }), 1);
  assert.equal(await with_({ pid: dead, host: "other-host", at: h.clock - 600_001 }), 4);
  // Our own pid, not taken by this process: left by an earlier one that had the same number.
  assert.equal(await with_({ pid: process.pid, host: "test-host", at: h.clock }), 4);
  // A clock set back since the lock was written.
  assert.equal(await with_({ pid: process.ppid, host: "test-host", at: h.clock + 3_600_000 }), 4);
});

// ---------- round 2: a login does not write over another one ----------

function approvedMeanwhile(b: Fake, h: Harness, route: string) {
  const t = b.addToken("ada");
  b.onCall = (c) => {
    if (`${c.method} ${c.path}` !== route) return;
    writePending({
      broker_url: b.url, state: "collected", token: t.token, token_id: t.token_id, account_id: t.account_id,
      account_name: "ada", collected_at_ms: h.clock,
    }, h.home);
  };
  return t;
}

test("login does not write its new request over a token collected meanwhile", async () => {
  const b = await broker();
  const h = new Harness();
  const t = approvedMeanwhile(b, h, "POST /v1/device-logins");
  const r = await h.run(["login", "--broker", b.url]);
  assert.equal(r.code, 3, r.out + r.err);
  assert.match(r.out, /^Approved for the account "ada"/);
  assert.equal(h.pending().token, t.token);
  assert.equal(t.revoked, false);
});

test("login does not delete a finished request's file once it holds a collected token", async () => {
  const b = await broker();
  const h = new Harness();
  await waiting(b, h);
  b.expire();
  const t = approvedMeanwhile(b, h, TOKEN_ROUTE);
  const r = await h.run(["login", "--broker", b.url]);
  assert.equal(r.code, 3, r.out + r.err);
  assert.equal(h.pending().token, t.token);
  assert.equal(b.count("POST /v1/device-logins"), 1);
});

test("login leaves another request that appeared meanwhile and uses it", async () => {
  const b = await broker();
  const h = new Harness();
  b.onCall = (c) => { if (c.path === "/v1/device-logins") pendingFor(b, h); };
  const r = await h.run(["login", "--broker", b.url]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`\\n  ${b.url}/c\\n`));
  assert.equal(h.pending().device_code, "swd_another");
});

// ---------- round 2: a 401 that is not the broker's ----------

test("R2-4 --confirm: a 401 without a broker code keeps the file and names --reject as the way out", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  b.override("GET /v1/me", 401, "<html>sign in</html>");
  const r = await h.run(["login", "--confirm"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /HTTP 401\) did not come from the broker/);
  assert.ok(r.err.endsWith(`To give up on this token run: ${NPX} login --reject\n`), r.err);
  assert.equal(h.pending().token, b.tokens[0]!.token);
});

// ---------- round 3: a broker that no longer answers itself must not block ----------

const stillWorks = (url: string) =>
  `The unconfirmed token for "${url}" could not be revoked: it still works. Revoke it in that broker's Cockpit under My broker tokens.\n`;

/** A collected token whose broker (a proxy in front of it, say) answers every call with an HTML 401. */
async function behindSignIn() {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  for (const route of ["GET /v1/me", `DELETE /v1/me/tokens/${b.tokens[0]!.token_id}`]) {
    for (let i = 0; i < 3; i++) b.override(route, 401, "<html>sign in</html>");
  }
  return { b, h };
}

test("R3-1 login --broker NEW gives up on a token behind a foreign 401 and goes on", async () => {
  const { b, h } = await behindSignIn();
  const next = await broker();
  const r = await h.run(["login", "--broker", next.url]);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.err.includes(stillWorks(b.url)), r.err);
  assert.match(r.out, /^Broker: [^\n]+\nOpen this link/);
  assert.equal(h.pending().broker_url, next.url);
});

test("R3-1 a bare login after 15 minutes does the same on the same broker", async () => {
  const { b, h } = await behindSignIn();
  h.clock += 16 * 60_000;
  const r = await h.run(["login"]);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.err.includes(stillWorks(b.url)), r.err);
  assert.equal(h.pending().state, "waiting");
});

test("R3-1 --confirm then --reject: the user can go on", async () => {
  const { b, h } = await behindSignIn();
  assert.equal((await h.run(["login", "--confirm"])).code, 1);
  assert.equal(h.pending().state, "collected");
  const r = await h.run(["login", "--reject"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, stillWorks(b.url));
  assert.deepEqual(h.files(), []);
});

// ---------- round 3: the file changes during an awaited call ----------

/** Another command's collected token takes the file's place while `route` is being answered. */
function replacedDuring(b: Fake, h: Harness, route: () => string, then: () => void = () => {}) {
  const t = b.addToken("eve");
  b.onCall = (c) => {
    if (`${c.method} ${c.path}` !== route()) return;
    b.onCall = () => {};
    then();
    writePending({
      broker_url: b.url, state: "collected", token: t.token, token_id: t.token_id, account_id: t.account_id,
      account_name: "eve", collected_at_ms: h.clock,
    }, h.home);
  };
  return t;
}

test("R3-2 after a failed hand-over, a file that changed during the revoke is not deleted", async () => {
  const b = await broker();
  const h = new Harness();
  await waiting(b, h);
  b.approve("ada");
  let full = true;
  const t = replacedDuring(b, h, () => `DELETE /v1/me/tokens/${b.tokens.at(-1)!.token_id}`, () => { full = false; });
  const r = await failing("renameSync", ([, to]) => full && String(to).endsWith("pending-login.json"), () => h.run(["login", "--wait"]));
  assert.equal(r.code, 1);
  assert.equal(h.pending()?.token, t.token);
});

test("R3-3 --confirm acts only on the token it asked /v1/me about", async () => {
  for (const cockpit of [false, true]) {
    const b = await broker();
    const h = new Harness();
    await collected(b, h);
    b.tokens[0]!.remote_owner = cockpit;
    const t = replacedDuring(b, h, () => "GET /v1/me");
    const r = await h.run(["login", "--confirm"]);
    assert.equal(r.code, 3, r.out + r.err);
    assert.match(r.out, /^Approved for the account "eve"/);
    assert.equal(h.pending()?.token, t.token, "the other command's token stays");
    assert.equal(t.revoked, false);
    assert.equal(existsSync(h.configFile()), false);
  }
});

test("R3-4 status says a 401 without a code did not come from the broker", async () => {
  const b = await broker();
  const h = new Harness();
  h.save(b.url, b.addToken("ada").token);
  b.override("GET /v1/me", 401, "<html>sign in</html>");
  const r = await h.run(["status"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /Token: could not be checked \(from the saved file\)\. The answer \(HTTP 401\) did not come from the broker\./);
});

// ---------- round 2: what a token already in use says ----------

test("a token already in use: confirm mentions an earlier one, reject says how to disconnect", async () => {
  for (const [flag, code, said] of [
    ["--confirm", 0, /An earlier token of this machine may still be listed in the Cockpit under My broker tokens\.\n$/],
    ["--reject", 1, /To disconnect this machine, revoke it in the Cockpit under My broker tokens\.\n$/],
  ] as const) {
    const b = await broker();
    const h = new Harness();
    await collected(b, h);
    h.save(b.url, b.tokens[0]!.token);
    const r = await h.run(["login", flag]);
    assert.equal(r.code, code);
    assert.match(r.out + r.err, said);
  }
});
