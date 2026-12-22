import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMention } from "../src/mention.ts";

test("matches @rs-id followed by text", () => {
  assert.deepEqual(parseMention("@rs-ab12 do the thing"), { to: "rs-ab12", text: "do the thing" });
  assert.deepEqual(parseMention("@rs-my-api   spaced"), { to: "rs-my-api", text: "spaced" });
  assert.deepEqual(parseMention("@rs-a1\nline1\nline2"), { to: "rs-a1", text: "line1\nline2" });
});

test("non matches", () => {
  for (const l of [
    "", "hello @rs-ab12 x", " @rs-ab12 x", "@rs-ab12", "@rs-ab12   ", "@RS-ab12 x", "@rs- x",
    "@rs-ab12: x", "@bob hi", "rs-ab12 hi", "@rs-ab12-  x", "@rs--  x", `@rs-${"a".repeat(40)} x`,
  ]) {
    assert.equal(parseMention(l), null, JSON.stringify(l));
  }
});
