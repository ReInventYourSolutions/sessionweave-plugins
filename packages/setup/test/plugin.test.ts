import { test } from "node:test";
import assert from "node:assert/strict";
import { stillMissing } from "../src/texts.ts";
import { Harness } from "./harness.ts";

const REPO = "ReInventYourSolutions/sessionweave-plugins";
const COMMANDS = {
  claude: [["claude", "plugin", "marketplace", "add", REPO], ["claude", "plugin", "install", "sessionweave@sessionweave"]],
  opencode: [["opencode", "plugin", "add", "@sessionweave/opencode"]],
  pi: [["pi", "install", `git:github.com/${REPO}`]],
};
const LIST = { claude: ["claude", "plugin", "list", "--json"], opencode: ["opencode", "plugin", "list"], pi: ["pi", "list"] };
type Name = keyof typeof COMMANDS;
const UPDATE = {
  claude: ["  claude plugin marketplace update sessionweave", "  claude plugin update sessionweave@sessionweave"],
  opencode: ["  opencode plugin update"],
  pi: [`  pi update git:github.com/${REPO}`],
};

/** A stand-in whose list command prints `listed` and `--version` prints `version`. */
function fake(h: Harness, name: Name, listed = "[]", version = "2.6.1", rest = "echo installing \"$1\""): void {
  h.fake(name, `case "$*" in
"--version") echo "${version}" ;;
"${LIST[name].slice(1).join(" ")}") echo '${listed}' ;;
*) ${rest} ;;
esac`);
}

for (const name of Object.keys(COMMANDS) as Name[]) {
  test(`plugin ${name}: without --yes it shows the commands and starts no program`, async () => {
    const h = new Harness();
    fake(h, name);
    const r = await h.run(["plugin", name]);
    assert.equal(r.code, 3);
    assert.equal(r.out, ["This will run:", ...COMMANDS[name].map((c) => `  ${c.join(" ")}`), "Run it with --yes after the user agrees.", ""].join("\n"));
    assert.equal(h.spawned.length, 0);
    assert.deepEqual(h.calls(), []);
  });

  test(`plugin ${name} --yes: runs the exact argument arrays, then says what is missing`, async () => {
    const h = new Harness();
    fake(h, name);
    const r = await h.run(["plugin", name, "--yes"]);
    assert.equal(r.code, 0);
    const extra = name === "opencode" ? [["opencode", "--version"]] : [];
    assert.deepEqual(h.calls(), [...extra, LIST[name], ...COMMANDS[name]]);
    for (const s of h.spawned) assert.notEqual(s.options.shell, true);
    assert.equal(h.spawned.at(-1)!.options.timeout, 300_000);
    assert.match(r.out, /installing /, "the program's output is passed through");
    assert.ok(r.out.endsWith(`${stillMissing(name).join("\n")}\n`));
  });

  test(`plugin ${name} --yes: already installed runs nothing`, async () => {
    const h = new Harness();
    const listed = { claude: '[{"id":"sessionweave@sessionweave"}]', opencode: "@sessionweave/opencode 0.2.0", pi: "git:github.com/ReInventYourSolutions/sessionweave-plugins" }[name];
    fake(h, name, listed);
    const r = await h.run(["plugin", name, "--yes"]);
    assert.equal(r.code, 0);
    assert.equal(r.out, ["Already installed.", "To update it, run:", ...UPDATE[name], ...stillMissing(name), ""].join("\n"));
    assert.deepEqual(h.calls().filter((c) => c[1] !== "--version"), [LIST[name]]);
  });

  test(`plugin ${name} --yes: a program that is not on the PATH`, async () => {
    const h = new Harness();
    const r = await h.run(["plugin", name, "--yes"]);
    assert.equal(r.code, 1);
    assert.equal(r.err, `${name} is not on this machine's PATH.\n`);
    assert.equal(h.spawned.length, 0);
  });
}

test("opencode below 2 is refused", async () => {
  const h = new Harness();
  fake(h, "opencode", "", "1.4.2");
  const r = await h.run(["plugin", "opencode", "--yes"]);
  assert.equal(r.code, 1);
  assert.equal(r.err, "opencode 2.x is required; this is 1.4.2.\n");
  assert.deepEqual(h.calls(), [["opencode", "--version"]]);
});

test("a failing install command stops there and exits 1", async () => {
  const h = new Harness();
  fake(h, "claude", "[]", "", "echo nope >&2; exit 7");
  const r = await h.run(["plugin", "claude", "--yes"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /nope/);
  assert.match(r.err, /exit 7/);
  assert.deepEqual(h.calls(), [LIST.claude, COMMANDS.claude[0]!]);
});

test("on Windows it says to use WSL", async () => {
  const h = new Harness();
  fake(h, "claude");
  const r = await h.run(["plugin", "claude", "--yes"], { platform: "win32" });
  assert.equal(r.code, 1);
  assert.equal(r.err, "Run this in WSL.\n");
  assert.equal(h.spawned.length, 0);
});

test("the token in the environment is not handed to the installers", async () => {
  const h = new Harness();
  h.env.SW_ACCOUNT_TOKEN = `swa_${"q".repeat(30)}`;
  h.extraSecrets = [h.env.SW_ACCOUNT_TOKEN];
  fake(h, "pi", "", "", 'echo "token=$SW_ACCOUNT_TOKEN"');
  const r = await h.run(["plugin", "pi", "--yes"]);
  assert.match(r.out, /token=\n/);
});

test("the channel texts: the allow list is mentioned only once it has been verified", () => {
  assert.equal(stillMissing("claude").some((l) => l.includes("allowedChannelPlugins")), false);
  assert.equal(stillMissing("claude", true).some((l) => l.includes("allowedChannelPlugins")), true);
  assert.deepEqual(stillMissing("other"), ["This agent has no SessionWeave plugin: it can be reached only while it is working."]);
});

test("no command in the texts ends with a full stop", () => {
  for (const name of ["claude", "opencode", "pi"] as const) {
    for (const line of stillMissing(name, true)) {
      assert.doesNotMatch(line, /(claude --resume|\/sessionweave:remote|\/remote-session-control|\/reload|plugin:sessionweave@sessionweave)[.,;:]/, line);
    }
  }
});

for (const name of Object.keys(COMMANDS) as Name[]) {
  test(`plugin ${name}: a missing program is said before the user is asked to agree`, async () => {
    const r = await new Harness().run(["plugin", name]);
    assert.equal(r.code, 1);
    assert.equal(r.err, `${name} is not on this machine's PATH.\n`);
    assert.equal(r.out, "");
  });
}
