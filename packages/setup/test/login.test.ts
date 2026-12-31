import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { broker, Harness, mode } from "./harness.ts";

const NPX = "cd ~ && npx -y @sessionweave/setup";

test("the whole link path: login, approval, wait, confirm", async () => {
  const b = await broker();
  const h = new Harness();
  h.env.CLAUDECODE = "1";

  const first = await h.run(["login", "--broker", b.url]);
  assert.equal(first.code, 0);
  assert.equal(first.out, [
    `Broker: ${b.url}. Show the user both lines. The page must show exactly this broker address; if not, deny.`,
    "Open this link to connect this machine:",
    `  https://cockpit.example.com/connect#code=BCDF-GHJK&broker=brk_0123456789abcdef&via=${encodeURIComponent(b.url)}`,
    `It works on any device for 15 minutes. After approving, run: ${NPX} login --wait`,
    "Not connected yet: show this link to the user.",
    "",
  ].join("\n"));
  assert.equal(first.err, "", "no plain-http warning for a loopback broker");
  assert.deepEqual(b.requests[0]!.body, { label: "test-host", hostname: "test-host", os: "linux", runtime: "claude" });
  const waiting = h.pending();
  assert.deepEqual(Object.keys(waiting), ["broker_url", "state", "device_code", "user_code", "verification_url", "expires_at_ms"]);
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.expires_at_ms, h.clock + 900_000);
  assert.equal(await mode(h.pendingFile()), 0o600);
  assert.equal(await mode(h.dir()), 0o700);

  h.onSleep = () => b.approve("ada");
  const waited = await h.run(["login", "--wait"]);
  assert.equal(waited.code, 3);
  assert.equal(waited.out, [
    `Approved for the account "ada" on the broker "${b.url}".`,
    `Ask the user whether this account is theirs. If yes, run: ${NPX} login --confirm`,
    `If not, run: ${NPX} login --reject`,
    "",
  ].join("\n"));
  const collected = h.pending();
  assert.equal(collected.state, "collected");
  assert.equal(collected.token, b.tokens[0]!.token);
  assert.equal(collected.account_name, "ada");
  assert.equal(collected.collected_at_ms, h.clock);
  assert.equal(await mode(h.pendingFile()), 0o600);
  assert.deepEqual(h.files(), ["pending-login.json"], "nothing saved before the confirmation");

  const confirmed = await h.run(["login", "--confirm"]);
  assert.equal(confirmed.code, 0);
  assert.equal(confirmed.out, `Connected to ${b.url} as "ada".\n`);
  assert.deepEqual(h.config(), { broker_url: b.url, account_token: b.tokens[0]!.token });
  assert.equal(await mode(h.configFile()), 0o600);
  assert.deepEqual(h.files(), ["config.json"]);
  assert.deepEqual(b.deletes(), []);

  const again = await h.run(["login"]);
  assert.equal(again.code, 0);
  assert.equal(again.out, `Already connected to ${b.url} as "ada".\n`);
  assert.equal(b.count("POST /v1/device-logins"), 1);
});

test("login twice while waiting prints the same link and starts one request", async () => {
  const b = await broker();
  const h = new Harness();
  const first = await h.run(["login", "--broker", b.url]);
  const second = await h.run(["login", "--broker", `${b.url}/mcp/`]);
  assert.equal(second.code, 0);
  assert.equal(second.out, first.out);
  assert.equal(b.count("POST /v1/device-logins"), 1);
  assert.equal(b.count("POST /v1/device-logins/token"), 1);
  assert.equal(b.requests[0]!.body.runtime, "");
});

test("login while waiting keeps the request when the broker cannot be asked", async () => {
  const b = await broker();
  const h = new Harness();
  const first = await h.run(["login", "--broker", b.url]);
  for (const [status, code] of [[429, "rate_limited"], [502, ""]] as const) {
    if (code) b.fail("POST /v1/device-logins/token", status, code);
    else b.override("POST /v1/device-logins/token", status, "<html>bad gateway</html>");
    const again = await h.run(["login", "--broker", b.url]);
    assert.equal(again.code, 0);
    assert.equal(again.out, first.out);
    assert.match(again.err, /Could not ask the broker/);
  }
  assert.equal(b.count("POST /v1/device-logins"), 1);
  assert.equal(h.pending().state, "waiting");
});

test("login while waiting collects an approved request; a finished one is replaced", async () => {
  const b = await broker();
  const h = new Harness();
  await h.run(["login", "--broker", b.url]);
  b.expire();
  const restarted = await h.run(["login", "--broker", b.url]);
  assert.equal(restarted.code, 0);
  assert.equal(b.count("POST /v1/device-logins"), 2);
  b.approve("ada");
  const approved = await h.run(["login", "--broker", b.url]);
  assert.equal(approved.code, 3);
  assert.match(approved.out, /^Approved for the account "ada" on the broker /);
  assert.equal(h.pending().state, "collected");
});

test("a waiting request for another broker is dropped", async () => {
  const one = await broker();
  const two = await broker();
  const h = new Harness();
  await h.run(["login", "--broker", one.url]);
  await h.run(["login", "--broker", two.url]);
  assert.equal(h.pending().broker_url, two.url);
  assert.equal(one.count("POST /v1/device-logins/token"), 0);
});

test("the administrator kind: a name is needed, then a code", async () => {
  const b = await broker();
  b.info.login_url = null;
  const h = new Harness();
  const noName = await h.run(["login", "--broker", b.url]);
  assert.equal(noName.code, 3);
  assert.equal(noName.out, 'Which account name should this machine use? Run the same command again and add "--name NAME"\n');
  assert.equal(b.count("POST /v1/device-logins"), 0);

  const started = await h.run(["login", "--broker", b.url, "--name", "ada"]);
  assert.equal(started.code, 0);
  assert.equal(started.out, [
    "Send the code BCDF-GHJK to the broker's administrator.",
    "If you already have a token, do not paste it in the chat. Run this yourself in a terminal, where the prompt is hidden:",
    `  ${NPX} login --broker ${b.url} --token-stdin`,
    `The request stays open for 24 hours. Then run: ${NPX} login --wait`,
    "",
  ].join("\n"));
  assert.equal(b.requests[0]!.body.account_name, "ada");
  assert.equal(h.pending().verification_url, null);
  assert.equal((await h.run(["login", "--broker", b.url])).out, started.out);
});

test("approved at once goes straight to the confirmation", async () => {
  const b = await broker();
  b.info.login_url = null;
  b.autoApprove = true;
  const h = new Harness();
  const r = await h.run(["login", "--broker", b.url, "--name", "lin"]);
  assert.equal(r.code, 3);
  assert.match(r.out, /^Approved for the account "lin" on the broker "[^"]+"\./);
  assert.equal(h.pending().state, "collected");
});

test("wait: still pending exits 4, after polling at the interval until the timeout", async () => {
  const b = await broker();
  const h = new Harness();
  await h.run(["login", "--broker", b.url]);
  const r = await h.run(["login", "--wait", "--timeout", "30"]);
  assert.equal(r.code, 4);
  assert.equal(r.out, "Not approved yet. Run this again to keep waiting.\n");
  assert.equal(b.count("POST /v1/device-logins/token"), 7);
  const before = h.clock;
  await h.run(["login", "--wait"]);
  assert.equal(h.clock - before, 90_000);
  assert.equal(h.pending().state, "waiting");
});

test("wait: the broker decides when a request is over, not the local clock", async () => {
  const b = await broker();
  const h = new Harness();
  await h.run(["login", "--broker", b.url]);
  h.clock += 7 * 86_400_000;
  b.approve();
  assert.equal((await h.run(["login", "--wait"])).code, 3);
});

test("wait: 429 and network errors are retried", async () => {
  const b = await broker();
  const h = new Harness();
  await h.run(["login", "--broker", b.url]);
  b.approve();
  b.fail("POST /v1/device-logins/token", 429, "rate_limited");
  b.override("POST /v1/device-logins/token", 503, "no body from a proxy");
  b.override("POST /v1/device-logins/token", 302, {}, { Location: "http://127.0.0.1:1/" });
  const r = await h.run(["login", "--wait"]);
  assert.equal(r.code, 3);
  assert.equal(b.count("POST /v1/device-logins/token"), 4);
});

test("wait: a timeout while the broker is unreachable exits 4 and says why", async () => {
  const b = await broker();
  const h = new Harness();
  await h.run(["login", "--broker", b.url]);
  b.stop();
  const r = await h.run(["login", "--wait", "--timeout", "5"]);
  assert.equal(r.code, 4);
  assert.match(r.err, /Could not reach/);
  assert.equal(h.pending().state, "waiting");
});

test("wait: denied, expired and a broker error end the request and remove the file", async () => {
  const cases: Array<[(b: Awaited<ReturnType<typeof broker>>) => void, RegExp]> = [
    [(b) => b.deny(), /^The request was denied\.\n$/],
    [(b) => b.expire(), /^The request is no longer valid \(expired[^\n]*\nFor a new link run: [^\n]*\n$/],
    [(b) => b.fail("POST /v1/device-logins/token", 409, "account_token_limit"), /^The account already has the maximum number of tokens[^\n]*\n$/],
    [(b) => b.fail("POST /v1/device-logins/token", 409, "account_not_active"), /^The account is not active[^\n]*\n$/],
    [(b) => b.fail("POST /v1/device-logins/token", 503, "device_login_failed"), /^The broker could not create the token[^\n]*\n$/],
  ];
  for (const [arrange, message] of cases) {
    const b = await broker();
    const h = new Harness();
    await h.run(["login", "--broker", b.url]);
    arrange(b);
    const r = await h.run(["login", "--wait"]);
    assert.equal(r.code, 1);
    assert.match(r.out + r.err, message);
    assert.equal(h.pending(), null);
  }
});

test("wait, confirm and reject without a request say so", async () => {
  const h = new Harness();
  for (const flag of ["--wait", "--confirm", "--reject"]) {
    const r = await h.run(["login", flag]);
    assert.equal(r.code, 1);
    assert.match(r.err, /no login request|nothing to (confirm|reject)/i);
  }
});

test("confirm before the approval says to wait", async () => {
  const b = await broker();
  const h = new Harness();
  await h.run(["login", "--broker", b.url]);
  const r = await h.run(["login", "--confirm"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /login --wait\n$/);
  assert.equal(h.pending().state, "waiting");
});

async function collected(b: Awaited<ReturnType<typeof broker>>, h: Harness, account = "ada", extra: string[] = []) {
  await h.run(["login", "--broker", b.url, ...extra]);
  b.approve(account);
  return h.run(["login", "--wait"]);
}

test("an unconfirmed token is asked about again, without any request", async () => {
  const b = await broker();
  const h = new Harness();
  const first = await collected(b, h);
  const calls = b.calls.length;
  h.clock += 15 * 60_000;
  h.env.SW_URL = b.url;
  for (const argv of [["login"], ["login", "--broker", b.url], ["login", "--wait"]]) {
    const r = await h.run(argv);
    assert.equal(r.code, 3);
    assert.equal(r.out, first.out);
  }
  assert.equal(b.calls.length, calls);
});

test("an unconfirmed token older than 15 minutes is revoked once, then login goes on", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  const old = b.tokens[0]!;
  h.clock += 15 * 60_000 + 1;
  const r = await h.run(["login", "--broker", b.url]);
  assert.equal(r.code, 0);
  assert.match(r.out, /^The approved token was not confirmed within 15 minutes: it was revoked\.\nBroker: [^\n]+\nOpen this link/);
  assert.deepEqual(b.deletes(), [`/v1/me/tokens/${old.token_id}`]);
  assert.equal(old.revoked, true);
  assert.equal(h.pending().state, "waiting");
});

test("an old unconfirmed token that cannot be revoked is reported", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  h.clock += 16 * 60_000;
  b.fail(`DELETE /v1/me/tokens/${b.tokens[0]!.token_id}`, 500, "boom");
  const r = await h.run(["login", "--broker", b.url]);
  assert.equal(r.code, 0);
  assert.match(r.err, /could not be revoked: it still works\. Revoke it in that broker's Cockpit under My broker tokens\./);
});

test("reject revokes the token with itself and saves nothing", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  const t = b.tokens[0]!;
  const r = await h.run(["login", "--reject"]);
  assert.equal(r.code, 0);
  assert.equal(r.out, "Rejected: the token was revoked and nothing was saved.\n");
  assert.deepEqual(b.deletes(), [`/v1/me/tokens/${t.token_id}`]);
  assert.equal(b.calls.at(-1)!.token, t.token);
  assert.deepEqual(h.files(), []);
});

test("reject keeps the request when the revoke fails, so it can be run again", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  b.fail(`DELETE /v1/me/tokens/${b.tokens[0]!.token_id}`, 500, "boom");
  const failed = await h.run(["login", "--reject"]);
  assert.equal(failed.code, 1);
  assert.match(failed.err, /could not be revoked/);
  assert.equal(h.pending().state, "collected");
  assert.equal((await h.run(["login", "--reject"])).code, 0);
});

test("replacing the same account's token: /v1/me with the new one, then the config, then the old one is revoked", async () => {
  const b = await broker();
  const old = b.addToken("ada");
  const h = new Harness();
  h.save(b.url, old.token);
  const waited = await collected(b, h, "ada", ["--replace"]);
  assert.match(waited.out, /\nConfirming replaces this machine's current token: it ends the remote sessions it registered and every token made with it\.\n$/);
  const fresh = b.tokens[1]!;
  const events: string[] = [];
  b.onCall = (c) => {
    const who = c.token === fresh.token ? "new" : "old";
    events.push(`${c.method} ${c.path} ${who} config=${h.config().account_token === fresh.token ? "new" : "old"}`);
  };
  const r = await h.run(["login", "--confirm"]);
  assert.equal(r.code, 0);
  assert.equal(r.out, `Connected to ${b.url} as "ada".\n`);
  assert.equal(events[0], "GET /v1/me new config=old");
  assert.equal(events.at(-1), `DELETE /v1/me/tokens/${old.token_id} new config=new`);
  assert.equal(old.revoked, true);
  assert.equal(fresh.revoked, false);
});

const OLD_STILL_WORKS = "The old token still works. Revoke it in the Cockpit under My broker tokens.\n";

test("replacing with another account does not revoke the old token", async () => {
  const b = await broker();
  const old = b.addToken("ada");
  const h = new Harness();
  h.save(b.url, old.token);
  const waited = await collected(b, h, "lin", ["--replace"]);
  assert.doesNotMatch(waited.out, /Confirming replaces/);
  const r = await h.run(["login", "--confirm"]);
  assert.equal(r.code, 0);
  assert.equal(r.out, `${OLD_STILL_WORKS}Connected to ${b.url} as "lin".\n`);
  assert.deepEqual(b.deletes(), []);
});

test("replacing another broker's token needs --replace, and never sends it there", async () => {
  const one = await broker();
  const two = await broker();
  const old = one.addToken("ada");
  const h = new Harness();
  h.save(one.url, old.token);
  const refused = await h.run(["login", "--broker", two.url]);
  assert.equal(refused.code, 3);
  assert.equal(refused.out,
    `This machine is connected to ${one.url}. Connecting it to ${two.url} replaces that. If that is what you want, run the same command again and add "--replace"\n`);
  assert.equal(two.calls.length, 0);

  h.env.SW_URL = two.url;
  assert.equal((await h.run(["login"])).code, 3);
  delete h.env.SW_URL;

  const waited = await collected(two, h, "ada", ["--replace"]);
  assert.equal(waited.out, [
    `Approved for the account "ada" on the broker "${two.url}".`,
    "Ask the user whether this account is theirs. If yes, run: cd ~ && npx -y @sessionweave/setup login --confirm --replace",
    "If not, run: cd ~ && npx -y @sessionweave/setup login --reject",
    `This machine is connected to ${one.url}. Confirming replaces that connection.`,
    "",
  ].join("\n"));
  const before = readFileSync(h.configFile(), "utf8");
  const unsure = await h.run(["login", "--confirm"]);
  assert.equal(unsure.code, 3);
  assert.match(unsure.out, /add "--replace"\n$/);
  assert.equal(readFileSync(h.configFile(), "utf8"), before);
  assert.equal(h.pending().state, "collected");
  const r = await h.run(["login", "--confirm", "--replace"]);
  assert.equal(r.code, 0);
  assert.equal(r.out, `${OLD_STILL_WORKS}Connected to ${two.url} as "ada".\n`);
  assert.equal(one.calls.length, 0);
  assert.ok(two.calls.every((c) => c.token !== old.token), "the saved token went to another broker");
});

const OLD_STAYS = "The old token stays: the new one was made with it, so revoking it would end the new one too.\n";

for (const depth of [1, 2]) {
  test(`a new token that the old one made (depth ${depth}): the old one is not revoked, and the new one keeps working`, async () => {
    const b = await broker();
    b.cascade = true;
    const old = b.addToken("ada");
    let parent = old;
    for (let i = 1; i < depth; i++) parent = b.addToken("ada", { minted_by: parent.token_id });
    const fresh = b.addToken("ada", { minted_by: parent.token_id });
    const h = new Harness();
    h.save(b.url, old.token);
    const r = await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: `${fresh.token}\n` });
    assert.equal(r.code, 0);
    assert.equal(r.out, `${OLD_STAYS}Connected to ${b.url} as "ada".\n`);
    assert.deepEqual(b.deletes(), []);
    assert.equal(fresh.revoked, false);
    assert.equal(h.config().account_token, fresh.token);
  });
}

test("a new token that the old one did not make ends the old one, also on a broker that cascades", async () => {
  const b = await broker();
  b.cascade = true;
  const old = b.addToken("ada");
  const other = b.addToken("ada");
  const fresh = b.addToken("ada", { minted_by: other.token_id });
  const h = new Harness();
  h.save(b.url, old.token);
  const r = await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: `${fresh.token}\n` });
  assert.equal(r.out, `Connected to ${b.url} as "ada".\n`);
  assert.equal(old.revoked, true);
  assert.equal(fresh.revoked, false);
});

test("a broker that does not say who made a token: the old one is revoked as before", async () => {
  const b = await broker();
  const old = b.addToken("ada");
  const fresh = b.addToken("ada", { minted_by: old.token_id });
  const h = new Harness();
  h.save(b.url, old.token);
  await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: `${fresh.token}\n` });
  assert.equal(old.revoked, true);
});

test("a redirect is not followed, so the saved token does not move", async () => {
  const other = await broker();
  const b = await broker();
  const old = b.addToken("ada");
  const h = new Harness();
  h.save(b.url, old.token);
  b.override("GET /v1/me", 307, {}, { Location: `${other.url}/v1/me` });
  b.override("GET /v1/info", 307, {}, { Location: `${other.url}/v1/info` });
  const r = await h.run(["login"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Could not reach .*redirect/);
  assert.equal(other.calls.length, 0);
});

test("a new token that does not work restores the old config byte for byte", async () => {
  const b = await broker();
  const old = b.addToken("ada");
  const h = new Harness();
  const bytes = `{ "account_token":"${old.token}",\n\t"broker_url" : "${b.url}/", "extra": 1}\n\n`;
  h.writeConfig(bytes);
  await collected(b, h, "ada", ["--replace"]);
  b.fail("GET /v1/me", 500, "boom");
  const r = await h.run(["login", "--confirm"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /did not work/);
  assert.equal(readFileSync(h.configFile(), "utf8"), bytes);
  assert.equal(await mode(h.configFile()), 0o600);
  assert.equal(old.revoked, false);
  assert.deepEqual(h.files(), ["config.json", "pending-login.json"]);
});

test("a new token that does not work on a fresh machine leaves no config", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  b.fail("GET /v1/me", 500, "boom");
  assert.equal((await h.run(["login", "--confirm"])).code, 1);
  assert.deepEqual(h.files(), ["pending-login.json"]);
});

test("a failed revoke of the old token is said; an old token that is already dead is not", async () => {
  const b = await broker();
  const old = b.addToken("ada");
  const h = new Harness();
  h.save(b.url, old.token);
  await collected(b, h, "ada", ["--replace"]);
  b.fail(`DELETE /v1/me/tokens/${old.token_id}`, 403, "permission_forbidden");
  const r = await h.run(["login", "--confirm"]);
  assert.equal(r.code, 0);
  assert.equal(r.out, `${OLD_STILL_WORKS}Connected to ${b.url} as "ada".\n`);

  old.revoked = true;
  h.save(b.url, old.token);
  await collected(b, h);
  const dead = await h.run(["login", "--confirm"]);
  assert.equal(dead.out, `Connected to ${b.url} as "ada".\n`);
});

test("confirm says when the environment overrides the saved file", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  h.env.SW_URL = b.url;
  const r = await h.run(["login", "--confirm"]);
  assert.equal(r.out, `Connected to ${b.url} as "ada".\nNote: SW_URL / SW_ACCOUNT_TOKEN in the environment override the saved file.\n`);
});

test("the broker is --broker, else SW_URL, else the saved one; SW_ACCOUNT_TOKEN goes to SW_URL", async () => {
  const saved = await broker();
  const env = await broker();
  const h = new Harness();
  const old = saved.addToken("ada");
  h.save(saved.url, old.token);
  assert.equal((await h.run(["login"])).out, `Already connected to ${saved.url} as "ada".\n`);

  const envToken = env.addToken("lin");
  h.env.SW_URL = env.url;
  h.env.SW_ACCOUNT_TOKEN = envToken.token;
  assert.equal((await h.run(["login"])).out, `Already connected to ${env.url} as "lin".\n`);
  assert.ok(env.calls.every((c) => c.token !== old.token));
});

test("the default broker is the public one", async () => {
  const h = new Harness();
  const seen: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string) => { seen.push(String(url)); throw new TypeError("offline"); }) as typeof fetch;
  try {
    assert.equal((await h.run(["login"])).code, 1);
  } finally { globalThis.fetch = real; }
  assert.deepEqual(seen, ["https://broker.sessionweave.com/v1/info"]);
});

test("a broker without device login asks for a token", async () => {
  for (const device_login of [false, undefined]) {
    const b = await broker();
    b.info.device_login = device_login;
    const h = new Harness();
    const r = await h.run(["login", "--broker", b.url]);
    assert.equal(r.code, 1);
    assert.equal(r.out + r.err,
      "This broker cannot connect machines by itself. Ask its administrator for a token. Do not paste it in the chat: " +
      "run this yourself in a terminal, where the prompt is hidden:\n" +
      `  cd ~ && npx -y @sessionweave/setup login --broker ${b.url} --token-stdin\n`);
    assert.equal(b.count("POST /v1/device-logins"), 0);
  }
});

test("an unwritable home starts no request", { skip: process.getuid?.() === 0 }, async () => {
  const b = await broker();
  const h = new Harness();
  chmodSync(h.home, 0o500);
  try {
    const r = await h.run(["login", "--broker", b.url]);
    assert.equal(r.code, 1);
    assert.match(r.err, /^Cannot write .*\.sessionweave\/remote: .*\. Nothing was requested\.\n$/);
    assert.equal(b.calls.length, 0);
  } finally { chmodSync(h.home, 0o700); }
});

test("an address with non-ASCII, spaces, ? or # or credentials is refused before any request", async () => {
  const b = await broker();
  const bad = [
    "https://bröker.example", "https://b.example/é", `${b.url} `, "https://b.exa mple", `${b.url}?k=hunter2`, `${b.url}#hunter2`,
    "http://user:hunter2@127.0.0.1", "ftp://b.example", "not a url", "",
  ];
  for (const url of bad) {
    for (const argv of [["login", "--broker", url], ["login", "--broker", url, "--token-stdin"]]) {
      const h = new Harness();
      const r = await h.run(argv, { stdin: `swa_${"a".repeat(30)}` });
      assert.equal(r.code, 1, JSON.stringify(url));
      assert.match(r.err, /broker address/);
      assert.doesNotMatch(r.out + r.err, /hunter2/);
      assert.deepEqual(h.files(), []);
    }
  }
  assert.equal(b.calls.length, 0);
});

test("plain http to another host is warned about", async () => {
  const h = new Harness();
  const real = globalThis.fetch;
  globalThis.fetch = (async () => { throw new TypeError("offline"); }) as typeof fetch;
  try {
    const r = await h.run(["login", "--broker", "http://broker.lan:8765"]);
    assert.match(r.err, /^Warning: broker\.lan:8765 is plain http: the token travels unencrypted\.\n/);
    for (const url of ["http://localhost:1", "http://127.9.9.9", "http://[::1]:1", "https://broker.lan"]) {
      assert.doesNotMatch((await h.run(["login", "--broker", url])).err, /Warning/, url);
    }
  } finally { globalThis.fetch = real; }
});

test("text from the broker is cleaned, a strange link is refused and a huge answer is not read", async () => {
  const b = await broker();
  const h = new Harness();
  b.fail("POST /v1/device-logins", 400, "invalid_request", "bad\u001b[31m\r\nname\u202e");
  const r = await h.run(["login", "--broker", b.url]);
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.err.replace(/\n$/, ""), /[\u0000-\u001f\u202e]/);

  b.override("POST /v1/device-logins", 201, {
    device_code: "swd_x", user_code: "BCDF-GHJK", verification_url: "javascript:alert(1)", expires_in: 900, interval: 5, status: "pending",
  });
  const link = await h.run(["login", "--broker", b.url]);
  assert.equal(link.code, 1);
  assert.doesNotMatch(link.out + link.err, /javascript/);
  assert.equal(h.pending(), null);

  b.override("GET /v1/info", 200, { pad: "x".repeat(70_000) });
  const big = await h.run(["login", "--broker", b.url]);
  assert.equal(big.code, 1);
  assert.match(big.err, /too large/);
});

test("a broker that echoes a token in an error does not get it printed", async () => {
  const b = await broker();
  const h = new Harness();
  const t = b.addToken("ada");
  b.fail("GET /v1/me", 400, "invalid_request", `no such thing as ${t.token}`);
  const r = await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: `${t.token}\n` });
  assert.equal(r.code, 1);
});

test("a server that never answers is given up on", async () => {
  const silent = createServer(() => {});
  await new Promise<void>((ok) => silent.listen(0, "127.0.0.1", ok));
  const real = AbortSignal.timeout;
  const asked: number[] = [];
  AbortSignal.timeout = (ms: number) => { asked.push(ms); return real.call(AbortSignal, 50); };
  try {
    const r = await new Harness().run(["login", "--broker", `http://127.0.0.1:${(silent.address() as AddressInfo).port}`]);
    assert.equal(r.code, 1);
    assert.match(r.err, /Could not reach/);
    assert.deepEqual(asked, [15_000]);
  } finally {
    AbortSignal.timeout = real;
    silent.closeAllConnections();
    silent.close();
  }
});

test("--token-stdin saves an ordinary token and drops a pending request", async () => {
  const b = await broker();
  const h = new Harness();
  await h.run(["login", "--broker", b.url]);
  const t = b.addToken("ada");
  const r = await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: `${t.token}\n` });
  assert.equal(r.code, 0);
  assert.equal(r.out, `Connected to ${b.url} as "ada".\n`);
  assert.deepEqual(h.config(), { broker_url: b.url, account_token: t.token });
  assert.equal(await mode(h.configFile()), 0o600);
  assert.deepEqual(h.files(), ["config.json"]);
});

test("--token-stdin revokes a token that was collected and never confirmed", async () => {
  const b = await broker();
  const h = new Harness();
  await collected(b, h);
  const unused = b.tokens[0]!;
  const t = b.addToken("ada");
  assert.equal((await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: t.token })).code, 0);
  assert.equal(unused.revoked, true);
  assert.deepEqual(b.deletes(), [`/v1/me/tokens/${unused.token_id}`]);
});

test("--token-stdin reads a hidden line in a terminal", async () => {
  const b = await broker();
  const h = new Harness();
  const t = b.addToken("ada");
  const r = await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: `${t.token}x\x7f\r`, isTTY: true });
  assert.equal(r.code, 0);
  assert.match(r.err, /hidden/);
  assert.equal(h.config().account_token, t.token);
});

test("--token-stdin refuses a remote_owner token, bad shapes and a token the broker does not know", async () => {
  const b = await broker();
  const h = new Harness();
  const cockpit = b.addToken("ada", { remote_owner: true });
  const refused = await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: cockpit.token });
  assert.equal(refused.code, 1);
  assert.equal(refused.err, "This is a Cockpit token (remote_owner). It must not be stored on an agent's machine. Create an ordinary token instead.\n");
  const calls = b.calls.length;
  const long = `swa_${"a".repeat(1100)}`;
  for (const stdin of ["", "swa_short", "swd_" + "a".repeat(30), `swa_${"a".repeat(30)} x`, long, `swa_${"a".repeat(257)}`]) {
    h.extraSecrets = stdin.length > 20 ? [stdin] : [];
    const r = await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin });
    assert.equal(r.code, 1, stdin.slice(0, 20));
    assert.match(r.err, /not look like a SessionWeave token/);
  }
  assert.equal(b.calls.length, calls);
  const unknown = await h.run(["login", "--broker", b.url, "--token-stdin"], { stdin: `swa_${"z".repeat(30)}` });
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /refused/);
  assert.deepEqual(h.files(), []);
});

test("--token-stdin needs --replace to move to another broker", async () => {
  const one = await broker();
  const two = await broker();
  const h = new Harness();
  h.save(one.url, one.addToken("ada").token);
  const t = two.addToken("ada");
  const refused = await h.run(["login", "--broker", two.url, "--token-stdin"], { stdin: t.token });
  assert.equal(refused.code, 3);
  assert.match(refused.out, /add "--replace"\n$/);
  assert.equal(two.calls.length, 0);
  const r = await h.run(["login", "--broker", two.url, "--token-stdin", "--replace"], { stdin: t.token });
  assert.equal(r.code, 0);
  assert.equal(r.out, `${OLD_STILL_WORKS}Connected to ${two.url} as "ada".\n`);
  assert.equal(one.calls.length, 0);
});

test("an error when the request is made is said as its meaning, in one line", async () => {
  const b = await broker();
  const h = new Harness();
  b.fail("POST /v1/device-logins", 429, "device_login_limit");
  const limit = await h.run(["login", "--broker", b.url]);
  assert.equal(limit.code, 1);
  assert.equal(limit.err, "Too many open login requests from this address. Try again later.\n");
  b.override("GET /v1/info", 502, "<html>");
  const proxy = await h.run(["login", "--broker", b.url]);
  assert.equal(proxy.err, "The broker answered with an error: HTTP 502\n");
});

test("a token collected from another broker is not offered: it is revoked there, then the new request starts", async () => {
  for (const age of [0, 16 * 60_000]) {
    const one = await broker();
    const two = await broker();
    const h = new Harness();
    await collected(one, h);
    const unused = one.tokens[0]!;
    h.clock += age;
    const r = await h.run(["login", "--broker", two.url]);
    assert.equal(r.code, 0);
    assert.match(r.out, /^The [^\n]+\nBroker: [^\n]+\nOpen this link/);
    assert.equal(r.err, "");
    assert.deepEqual(one.deletes(), [`/v1/me/tokens/${unused.token_id}`]);
    assert.equal(unused.revoked, true);
    assert.equal(h.pending().broker_url, two.url);
    assert.equal(h.pending().state, "waiting");
    assert.ok(two.calls.every((c) => c.token === null), "the token went to the other broker");
  }
});

test("when that revoke fails it says the token still works and where to revoke it", async () => {
  const one = await broker();
  const two = await broker();
  const h = new Harness();
  await collected(one, h);
  one.fail(`DELETE /v1/me/tokens/${one.tokens[0]!.token_id}`, 500, "boom");
  const r = await h.run(["login", "--broker", two.url]);
  assert.equal(r.code, 0);
  assert.equal(r.err, `The unconfirmed token for "${one.url}" could not be revoked: it still works. Revoke it in that broker's Cockpit under My broker tokens.\n`);
  assert.equal(h.pending().broker_url, two.url);
});

/** The collected token turns out to be a Cockpit token. */
async function cockpitCollected(b: Awaited<ReturnType<typeof broker>>, h: Harness, bytes?: string) {
  if (bytes !== undefined) h.writeConfig(bytes);
  await collected(b, h, "ada", bytes === undefined ? [] : ["--replace"]);
  const t = b.tokens.at(-1)!;
  t.remote_owner = true;
  return t;
}

test("--confirm refuses a remote_owner token, revokes it and leaves the configuration byte for byte", async () => {
  const b = await broker();
  const old = b.addToken("ada");
  const h = new Harness();
  const bytes = `{ "account_token":"${old.token}",\n\t"broker_url" : "${b.url}/" }\n\n`;
  const t = await cockpitCollected(b, h, bytes);
  const r = await h.run(["login", "--confirm"]);
  assert.equal(r.code, 1);
  assert.equal(r.err, "This is a Cockpit token (remote_owner). It must not be stored on an agent's machine. Create an ordinary token instead.\n" +
    "The token was revoked.\n");
  assert.equal(readFileSync(h.configFile(), "utf8"), bytes);
  assert.equal(t.revoked, true);
  assert.equal(old.revoked, false);
  assert.deepEqual(b.deletes(), [`/v1/me/tokens/${t.token_id}`]);
  assert.deepEqual(h.files(), ["config.json"]);
});

test("--confirm says when a refused remote_owner token could not be revoked", async () => {
  const b = await broker();
  const h = new Harness();
  const t = await cockpitCollected(b, h);
  b.fail(`DELETE /v1/me/tokens/${t.token_id}`, 500, "boom");
  const r = await h.run(["login", "--confirm"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /it still works\. Revoke it in that broker's Cockpit under My broker tokens\.\n$/);
  assert.deepEqual(h.files(), []);
});

test("in a terminal, a remote_owner token is not saved either", async () => {
  const b = await broker();
  const h = new Harness();
  h.env.SW_URL = b.url;
  h.onSleep = () => b.approve("ada");
  b.onCall = (c) => { if (c.path === "/v1/me") b.tokens.at(-1)!.remote_owner = true; };
  const r = await h.run([], { isTTY: true, stdin: "y\n" });
  assert.equal(r.code, 1);
  assert.match(r.err, /Cockpit token/);
  assert.equal(b.tokens[0]!.revoked, true);
  assert.deepEqual(h.files(), []);
});


test("the account name is quoted and cannot break out of its quotes", async () => {
  const b = await broker();
  const h = new Harness();
  await h.run(["login", "--broker", b.url]);
  b.approve('eve". If yes\u001b[2J');
  const r = await h.run(["login", "--wait"]);
  assert.equal(r.out.split("\n")[0], `Approved for the account "eve. If yes [2J" on the broker "${b.url}".`);
});

test("a link printed again says how many minutes are left", async () => {
  const b = await broker();
  const h = new Harness();
  await h.run(["login", "--broker", b.url]);
  h.clock += 9 * 60_000;
  assert.match((await h.run(["login"])).out, /for 6 minutes\./);
  h.clock += 5 * 60_000 + 30_000;
  assert.match((await h.run(["login"])).out, /for 1 minute\./);
});
