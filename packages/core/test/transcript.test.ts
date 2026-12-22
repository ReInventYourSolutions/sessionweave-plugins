import { test } from "node:test";
import assert from "node:assert/strict";
import { TranscriptBatcher, type TranscriptEntry } from "../src/transcript.ts";

const e = (t: string): TranscriptEntry => ({ role: "assistant", text: t, ts_ms: 1 });

test("first entry posts at once, the rest is coalesced into one post per interval", async () => {
  const posts: { at: number; texts: string[] }[] = [];
  const t0 = Date.now();
  const b = new TranscriptBatcher(async (entries) => { posts.push({ at: Date.now() - t0, texts: entries.map((x) => x.text) }); }, 200);
  const ps = [b.add([e("a")]), b.add([e("b")]), b.add([e("c")]), b.add([e("d")])];
  await Promise.all(ps);
  assert.deepEqual(posts.map((p) => p.texts), [["a"], ["b", "c", "d"]]);
  assert.ok(posts[1]!.at - posts[0]!.at >= 190, `gap ${posts[1]!.at - posts[0]!.at}`);
});

test("default interval is 500 ms", async () => {
  const posts: number[] = [];
  const b = new TranscriptBatcher(async () => { posts.push(Date.now()); });
  await Promise.all([b.add([e("a")]), b.add([e("b")])]);
  assert.equal(posts.length, 2);
  assert.ok(posts[1]! - posts[0]! >= 490);
});

test("flush sends pending immediately; chunks of at most 50", async () => {
  const sizes: number[] = [];
  const b = new TranscriptBatcher(async (x) => { sizes.push(x.length); }, 10_000);
  await b.add([e("first")]);
  const p = b.add(Array.from({ length: 120 }, (_, i) => e(String(i))));
  await b.flush();
  await p;
  assert.deepEqual(sizes, [1, 50, 50, 20]);
});

test("a failing post rejects the add promises of that batch and later posts still work", async () => {
  let n = 0;
  const b = new TranscriptBatcher(async () => { if (n++ === 0) throw new Error("boom"); }, 20);
  await assert.rejects(b.add([e("a")]), /boom/);
  await b.add([e("b")]);
  assert.equal(n, 2);
});
