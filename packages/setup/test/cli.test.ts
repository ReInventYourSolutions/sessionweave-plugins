import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { Input, type Io } from "../src/io.ts";
import { start } from "../src/start.ts";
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

test("in a terminal, an account that is not yours is rejected", async () => {
  const b = await broker();
  const h = new Harness();
  h.env.SW_URL = b.url;
  h.onSleep = () => b.approve("eve");
  const r = await h.run([], { isTTY: true, stdin: "n\n" });
  assert.equal(r.code, 0);
  assert.match(r.out, /Rejected: the token was revoked/);
  assert.equal(b.tokens[0]!.revoked, true);
  assert.deepEqual(h.files(), []);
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

test("echo is off before the hidden prompt appears", async () => {
  const events: string[] = [];
  const stdin = Object.assign(Readable.from([Buffer.from("x\r")]), { setRawMode: (raw: boolean) => events.push(`raw ${raw}`) });
  const input = new Input({ stdin, stderr: { write: (s: string) => events.push(`write ${s}`) } } as unknown as Io);
  assert.equal(await input.line("Paste: ", true), "x");
  assert.deepEqual(events.slice(0, 2), ["raw true", "write Paste: "]);
});
