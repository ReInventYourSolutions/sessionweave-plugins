import assert from "node:assert/strict";
import { test } from "node:test";
import { brokerSummary, visible } from "../src/approval-text.ts";

test("visible: backslash and a literal newline glyph cannot forge escapes or newlines", () => {
  assert.equal(visible("a\nb"), "a⏎b");
  assert.equal(visible("a⏎b"), "a\\u23ceb");
  assert.equal(visible("\\x1b"), "\\\\x1b");
  assert.notEqual(visible("\x1b"), visible("\\x1b"));
  assert.equal(visible("\x1b"), "\\x1b");
  assert.notEqual(visible("\n"), visible("⏎"));
});

test("visible: classes of invisible characters are all escaped", () => {
  const cases: [string, string][] = [
    ["\u0007", "\\x07"], ["\t", "\\x09"], ["\u007f", "\\x7f"], ["\u0085", "\\x85"],       // controls
    ["\u061c", "\\u061c"], ["\u202e", "\\u202e"], ["\u2066", "\\u2066"], ["\u200f", "\\u200f"], // bidi
    ["\u00a0", "\\xa0"], ["\u2003", "\\u2003"], ["\u3000", "\\u3000"], ["\u1680", "\\u1680"],     // non-ASCII spaces
    ["\ufe0f", "\\ufe0f"], ["\u{e0100}", "\\u{e0100}"], ["\u180b", "\\u180b"],                    // variation selectors
    ["\u3164", "\\u3164"], ["\uffa0", "\\uffa0"], ["\u115f", "\\u115f"], ["\u1160", "\\u1160"], ["\u2800", "\\u2800"], // fillers
    ["\u200b", "\\u200b"], ["\ufeff", "\\ufeff"], ["\u00ad", "\\xad"], ["\u{e0041}", "\\u{e0041}"], // format, tag
    ["\ud800", "\\ud800"], ["\u0378", "\\u0378"], ["\ue000", "\\ue000"],                          // lone surrogate, unassigned, private use
  ];
  for (const [raw, want] of cases) assert.equal(visible(`a${raw}b`), `a${want}b`, JSON.stringify(raw));
  assert.equal(visible("plain ascii é ü 日本 😀"), "plain ascii é ü 日本 😀");
});

test("visible: line/paragraph separators and long combining runs are escaped, ordinary accents stay", () => {
  assert.equal(visible("a\u2028b"), "a\\u2028b");
  assert.equal(visible("a\u2029b"), "a\\u2029b");
  const zalgo = "e" + "\u0301\u0302\u0303\u0304\u0305";
  assert.equal(visible(zalgo), "e\u0301\u0302\\u0303\\u0304\\u0305");
  assert.equal(visible("cafe\u0301 naïve Ångström ñ \u0915\u094d\u0937"), "cafe\u0301 naïve Ångström ñ \u0915\u094d\u0937");
  assert.equal(visible("e\u0301x\u0301\u0302"), "e\u0301x\u0301\u0302", "the count restarts after a base character");
});

test("brokerSummary: short text whole; long text is head + omitted marker + tail within 2000", () => {
  assert.equal(brokerSummary("short"), "short");
  const full = "H".repeat(1500) + "M".repeat(3000) + "TAIL";
  const s = brokerSummary(full);
  assert.ok([...s].length <= 2000);
  assert.ok(s.startsWith("HHH") && s.endsWith("TAIL"));
  const m = /\[… (\d+) characters omitted — see the terminal …\]/.exec(s);
  assert.ok(m);
  assert.equal([...full].length - Number(m[1]), [...s].length - [...m[0]].length);
});
