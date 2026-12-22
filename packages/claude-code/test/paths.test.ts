import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanStale, claudeDir, findClaudePid, parseChannelsArgs, readCurrent, socketPath, writeCurrent } from "../src/paths.ts";

test("parseChannelsArgs detects the plugin in --channels and the development flag, in every spelling", () => {
  const yes = [
    ["claude", "--dangerously-load-development-channels", "plugin:sessionweave@sessionweave"],
    ["claude", "--channels", "plugin:sessionweave@sessionweave"],
    ["claude", "--channels=plugin:sessionweave@sessionweave"],
    ["claude", "--resume", "x", "--dangerously-load-development-channels=plugin:sessionweave@mkt"],
    ["claude", "--channels", "plugin:other@m", "plugin:sessionweave@m", "--verbose"],
  ];
  for (const a of yes) assert.equal(parseChannelsArgs(a), true, a.join(" "));
  const no = [
    ["claude"], ["claude", "--resume", "x"],
    ["claude", "--channels", "plugin:other@m"],
    ["claude", "--dangerously-load-development-channels", "server:sessionweave"],
    ["claude", "--model", "plugin:sessionweave@m"],
    ["claude", "--channels", "plugin:other@m", "--model", "plugin:sessionweave@m"],
    ["claude", "--channelsx", "plugin:sessionweave@m"],
  ];
  for (const a of no) assert.equal(parseChannelsArgs(a), false, a.join(" "));
});

test("current session files are 0600 in a 0700 dir; stale ones (dead pid) are removed", () => {
  const home = mkdtempSync(join(tmpdir(), "swpa-"));
  writeCurrent(process.pid, { session_id: "s", source: "startup" }, { home });
  writeCurrent(2 ** 22 + 12345, { session_id: "dead", source: "startup" }, { home });
  assert.equal(statSync(join(claudeDir({ home }), `current-${process.pid}.json`)).mode & 0o777, 0o600);
  assert.equal(statSync(claudeDir({ home })).mode & 0o777, 0o700);
  assert.equal(readCurrent(process.pid, { home })?.session_id, "s");
  cleanStale({ home });
  assert.equal(readCurrent(2 ** 22 + 12345, { home }), null);
  assert.equal(readCurrent(process.pid, { home })?.session_id, "s");
});

test("readCurrent tolerates garbage", () => {
  const home = mkdtempSync(join(tmpdir(), "swpa-"));
  writeCurrent(1, { session_id: "x" }, { home });
  writeFileSync(join(claudeDir({ home }), "current-1.json"), "{not json");
  assert.equal(readCurrent(1, { home }), null);
  assert.equal(readCurrent(99999999, { home }), null);
});

test("socketPath is per claude pid inside the private dir", () => {
  assert.equal(socketPath(5, { home: "/h" }), "/h/.sessionweave/remote/claude/sock-5");
});

test("findClaudePid skips shell wrappers and stops at the first non-shell ancestor", () => {
  const table: Record<number, { ppid: number; comm: string }> = {
    10: { ppid: 20, comm: "sh" }, 20: { ppid: 30, comm: "bash" }, 30: { ppid: 1, comm: "claude" },
  };
  const look = (p: number) => table[p] ?? null;
  assert.equal(findClaudePid(10, look), 30);
  assert.equal(findClaudePid(30, look), 30);
  assert.equal(findClaudePid(99, look), 99); // unknown: keep what we were given
});
