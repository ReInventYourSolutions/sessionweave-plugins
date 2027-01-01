import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { Input, type Io } from "../src/io.ts";
import { start } from "../src/start.ts";
import { OLD_TOKEN_WORKS, stillMissing } from "../src/texts.ts";
import { broker, Harness } from "./harness.ts";

test("Node below 22 gets one clear line and nothing else is loaded", async () => {
  for (const version of ["20.20.2", "18.0.0", "8.0.0"]) {
    let out = "";
    let loaded = false;
    const code = await start(version, (s) => { out += s; }, async () => { loaded = true; return 0; });
    assert.equal(code, 1);
    assert.equal(out, `SessionWeave setup needs Node 22 or later; this is ${version}. Without it, the skill shows how to connect with curl.\n`);
    assert.equal(loaded, false);
  }
  for (const version of ["22.0.0", "24.1.0"]) {
    assert.equal(await start(version, () => assert.fail("printed"), async () => 7), 7);
  }
});

test("--help prints the usage and exits 0; no arguments without a terminal exits 2", async () => {
  const h = new Harness();
  const help = await h.run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /Usage:/);
  const bare = await h.run([]);
  assert.equal(bare.code, 2);
  assert.match(bare.err, /Usage:/);
});

test("wrong usage exits 2 and does not repeat the arguments", async () => {
  const h = new Harness();
  const secret = `swa_${"k".repeat(30)}`;
  h.extraSecrets = [secret];
  const bad = [
    ["nope"], ["login", secret], ["login", "--token", secret], ["login", "--wait", "--confirm"], ["login", "--timeout", "30"],
    ["login", "--wait", "--timeout", "4"], ["login", "--wait", "--timeout", "601"], ["login", "--wait", "--timeout", "ten"],
    ["plugin"], ["plugin", "vim"], ["plugin", "claude", "pi"], ["status", "x"],
  ];
  for (const argv of bad) {
    const r = await h.run(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.match(r.err, /Usage:/);
  }
  assert.deepEqual(h.files(), []);
});

test("in a terminal, no arguments goes through every step and installs only after a yes", async () => {
  const b = await broker();
  const h = new Harness();
  h.env.SW_URL = b.url;
  h.onSleep = () => b.approve("ada");
  h.fake("pi", "echo nothing");
  const declined = await h.run([], { isTTY: true, stdin: "y\n\n" });
  assert.equal(declined.code, 0);
  assert.match(declined.out, /Open this link/);
  assert.match(declined.out, /Is the account "ada" on "[^"]+" yours\? \[y\/N\]/);
  assert.match(declined.out, /Connected to /);
  assert.match(declined.out, /Run these now\? \[y\/N\]/);
  assert.deepEqual(h.calls(), [["pi", "list"]]);

  const accepted = await h.run([], { isTTY: true, stdin: "y\n" });
  assert.equal(accepted.code, 0);
  assert.match(accepted.out, /Already connected/);
  assert.deepEqual(h.calls().at(-1), ["pi", "install", "git:github.com/ReInventYourSolutions/sessionweave-plugins"]);
});

test("in a terminal, an account that is not yours is rejected and setup stops there", async () => {
  const b = await broker();
  const h = new Harness();
  h.env.SW_URL = b.url;
  h.onSleep = () => b.approve("eve");
  h.fake("pi", "echo nothing");
  const r = await h.run([], { isTTY: true, stdin: "n\ny\n" });
  assert.equal(r.code, 1);
  assert.ok(r.out.endsWith("Rejected: the token was revoked and nothing was saved.\nTo try again, run the same command again.\n"), r.out);
  assert.doesNotMatch(r.out, /plugin|Run these now/);
  assert.deepEqual(h.calls(), []);
  assert.equal(b.tokens[0]!.revoked, true);
  assert.deepEqual(h.files(), []);
});

test("in a terminal, a rejected token that cannot be revoked still says that nothing was saved", async () => {
  const b = await broker();
  const h = new Harness();
  h.env.SW_URL = b.url;
  h.onSleep = () => b.approve("eve");
  // A 401 that is not the broker's: the request is given up, the token is not known to be revoked.
  b.onCall = (c) => { if (c.method === "DELETE") b.override(`DELETE ${c.path}`, 401, "<html>"); };
  h.fake("pi", "echo nothing");
  const r = await h.run([], { isTTY: true, stdin: "n\ny\n" });
  assert.equal(r.code, 1);
  assert.ok(r.out.endsWith("Nothing was saved. To try again, run the same command again.\n"), r.out + r.err);
  assert.deepEqual(h.calls(), []);
});

test("in a terminal, it asks for the account name or a token when the broker needs them", async () => {
  const b = await broker();
  b.info.login_url = null;
  const h = new Harness();
  h.env.SW_URL = b.url;
  h.onSleep = () => b.approve("ada");
  const named = await h.run([], { isTTY: true, stdin: "ada\ny\n" });
  assert.equal(named.code, 0);
  assert.equal(b.tokens.length, 1);
  assert.match(named.out, /Connected to /);

  b.info.device_login = false;
  const t = b.addToken("lin");
  const other = new Harness();
  other.env.SW_URL = b.url;
  const typed = await other.run([], { isTTY: true, stdin: `${t.token}\n` });
  assert.equal(typed.code, 0);
  assert.equal(other.config().account_token, t.token);
});

test("in a terminal, another broker is replaced only after a yes", async () => {
  const one = await broker();
  const two = await broker();
  const h = new Harness();
  h.save(one.url, one.addToken("ada").token);
  h.env.SW_URL = two.url;
  const r = await h.run([], { isTTY: true, stdin: "\n" });
  assert.equal(r.code, 3);
  assert.equal(two.calls.length, 0);
});

test("in a terminal, a token approved earlier that replaces another broker needs a second yes", async () => {
  const one = await broker();
  const two = await broker();
  const h = new Harness();
  h.save(one.url, one.addToken("ada").token);
  h.env.SW_URL = two.url;
  await h.run(["login", "--replace"]);
  two.approve("ada");
  await h.run(["login", "--wait"]);
  const no = await h.run([], { isTTY: true, stdin: "y\n\n" });
  assert.equal(no.code, 3);
  assert.equal(h.config().broker_url, one.url);
  const yes = await h.run([], { isTTY: true, stdin: "y\ny\n" });
  assert.equal(yes.code, 0);
  assert.equal(h.config().broker_url, two.url);
});

const GUIDED_SETUP = "cd ~ && npx -y @sessionweave/setup";
const link = (b: { url: string }) =>
  `  https://cockpit.example.com/connect#code=BCDF-GHJK&broker=brk_0123456789abcdef&via=${encodeURIComponent(b.url)}`;

test("--broker alone in a terminal is the guided way, in words for a person", async () => {
  const b = await broker();
  const h = new Harness();
  h.save("https://old.example", `swa_${"o".repeat(30)}`);
  h.extraSecrets = [`swa_${"o".repeat(30)}`];
  h.onSleep = () => b.approve("ada");
  h.fake("pi", "echo git:github.com/ReInventYourSolutions/sessionweave-plugins");
  const r = await h.run(["--broker", b.url], { isTTY: true, stdin: "y\ny\n" });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out, [
    `This machine is connected to https://old.example. Connecting it to ${b.url} replaces that.`,
    `Replace it? [y/N] Broker: ${b.url}. The page must show exactly this broker address; if not, deny.`,
    "Open this link to connect this machine:",
    link(b),
    "It works on any device for 15 minutes. Waiting for your approval.",
    `Approved for the account "ada" on the broker "${b.url}".`,
    "This machine is connected to https://old.example. Confirming replaces that connection.",
    `Is the account "ada" on "${b.url}" yours? [y/N] ${OLD_TOKEN_WORKS}`,
    `Connected to ${b.url} as "ada".`,
    "pi: plugin installed",
    "To update it, run:",
    "  pi update git:github.com/ReInventYourSolutions/sessionweave-plugins",
    ...stillMissing("pi"),
    "",
  ].join("\n"));
  assert.equal(h.config().broker_url, b.url);
});

test("--broker wins over SW_URL, in the guided way and with login", async () => {
  const named = await broker();
  const env = await broker();
  const h = new Harness();
  h.env.SW_URL = env.url;
  h.onSleep = () => named.approve("ada");
  const r = await h.run(["--broker", named.url], { isTTY: true, stdin: "y\n" });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(h.config().broker_url, named.url);
  const agent = new Harness();
  agent.env.SW_URL = env.url;
  assert.equal((await agent.run(["login", "--broker", named.url])).code, 0);
  assert.equal(env.calls.length, 0);
});

test("--broker alone without a terminal stays wrong usage, and login --broker keeps the words for an agent", async () => {
  const b = await broker();
  const h = new Harness();
  const bare = await h.run(["--broker", b.url]);
  assert.equal(bare.code, 2);
  assert.match(bare.err, /Usage:/);
  assert.equal(b.calls.length, 0);
  const agent = await h.run(["login", "--broker", b.url], { isTTY: true });
  assert.match(agent.out, /Show the user both lines/);
  assert.match(agent.out, /After approving, run: /);
});

test("--broker alone with another option is wrong usage; a bad address is refused", async () => {
  const h = new Harness();
  assert.equal((await h.run(["--broker", "http://127.0.0.1:1", "--yes"], { isTTY: true })).code, 2);
  const bad = await h.run(["--broker", "nope"], { isTTY: true });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /not a broker address/);
});

test("guided, with a code: no commands for what it does itself", async () => {
  const b = await broker();
  b.info.login_url = null;
  const h = new Harness();
  const r = await h.run(["--broker", b.url], { isTTY: true, stdin: "ada\n" });
  assert.equal(r.code, 4);
  assert.equal(r.out, [
    "Send the code BCDF-GHJK to the broker's administrator.",
    `If you already have a token, press Ctrl+C and run: ${GUIDED_SETUP} login --broker ${b.url} --token-stdin`,
    "The request stays open for 24 hours. Waiting for the approval.",
    "Not approved yet. Run the same command again to keep waiting.",
    "",
  ].join("\n"));
  assert.equal(r.err, "Account name: ");
});

test("guided: a failed request says to run the same command again", async () => {
  const b = await broker();
  const h = new Harness();
  h.onSleep = () => b.expire();
  const expired = await h.run(["--broker", b.url], { isTTY: true });
  assert.equal(expired.code, 1);
  assert.match(expired.err, /\nFor a new link run the same command again\.\n$/);
  assert.doesNotMatch(expired.out + expired.err, /@sessionweave\/setup/);

  h.onSleep = () => {};
  b.fail("POST /v1/device-logins", 409, "account_token_limit");
  const full = await h.run(["--broker", b.url], { isTTY: true });
  assert.match(full.err, /then run the same command again\.?\n$/);
  assert.doesNotMatch(full.err, /@sessionweave\/setup/);
});

test("guided: a broker without device login asks for the token at the prompt", async () => {
  const b = await broker();
  b.info.device_login = false;
  const t = b.addToken("lin");
  const h = new Harness();
  const r = await h.run(["--broker", b.url], { isTTY: true, stdin: `${t.token}\n` });
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.out + r.err, /@sessionweave\/setup/);
  assert.match(r.err, /^This broker cannot connect machines by itself\. Ask its administrator for a token\.\n/);
});

test("echo is off before the hidden prompt appears", async () => {
  const events: string[] = [];
  const stdin = Object.assign(Readable.from([Buffer.from("x\r")]), { setRawMode: (raw: boolean) => events.push(`raw ${raw}`) });
  const input = new Input({ stdin, stderr: { write: (s: string) => events.push(`write ${s}`) } } as unknown as Io);
  assert.equal(await input.line("Paste: ", true), "x");
  assert.deepEqual(events.slice(0, 2), ["raw true", "write Paste: "]);
});
