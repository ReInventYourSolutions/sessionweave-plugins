import { test } from "node:test";
import assert from "node:assert/strict";
import { stillMissing } from "../src/texts.ts";
import { broker, Harness } from "./harness.ts";

test("status: connected from the file, with the runtimes found on the PATH", async () => {
  const b = await broker();
  const h = new Harness();
  h.save(b.url, b.addToken("ada").token);
  h.fake("claude", `echo '[{"id":"sessionweave@sessionweave"}]'`);
  h.fake("pi", "echo nothing");
  const r = await h.run(["status"]);
  assert.equal(r.code, 0);
  assert.equal(r.out, [
    `Broker: ${b.url}`,
    "Account: ada",
    "Token: works (from the saved file)",
    "Pending login: none",
    "claude: plugin installed",
    ...stillMissing("claude").map((l) => `  ${l}`),
    "pi: plugin not installed",
    "  To install it: npx -y @sessionweave/setup plugin pi",
    ...stillMissing("pi").map((l) => `  ${l}`),
    "",
  ].join("\n"));
  assert.deepEqual(h.calls(), [["claude", "plugin", "list", "--json"], ["pi", "list"]]);
});

test("status: the environment token, no runtime", async () => {
  const b = await broker();
  const h = new Harness();
  h.env.SW_URL = b.url;
  h.env.SW_ACCOUNT_TOKEN = b.addToken("lin").token;
  const r = await h.run(["status"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /Token: works \(from the environment\)/);
  assert.ok(r.out.endsWith(`${stillMissing("other")[0]}\n`));
});

test("status: not connected, a refused token, another broker in SW_URL and a pending login exit 1", async () => {
  const b = await broker();
  const other = await broker();
  const h = new Harness();
  const none = await h.run(["status"]);
  assert.equal(none.code, 1);
  assert.match(none.out, /^Not connected\. Run: npx -y @sessionweave\/setup login\n/);

  const t = b.addToken("ada");
  t.revoked = true;
  h.save(b.url, t.token);
  const refused = await h.run(["status"]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /Token: refused by the broker \(from the saved file\)/);

  h.env.SW_URL = other.url;
  const mismatch = await h.run(["status"]);
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.out, /saved token/);
  assert.equal(other.calls.length, 0);
  delete h.env.SW_URL;

  await h.run(["login", "--broker", b.url]);
  assert.match((await h.run(["status"])).out, /Pending login: waiting for approval, https:\/\/cockpit\.example\.com\/connect#code=/);
  b.approve("ada");
  await h.run(["login", "--wait"]);
  assert.match((await h.run(["status"])).out, /Pending login: approved for ada, not confirmed\n/);
});
