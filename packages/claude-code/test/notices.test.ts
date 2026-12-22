// The committed bundles contain third-party code: dist/THIRD_PARTY_NOTICES must carry the full licence
// text of every package bundled into them (the build writes it from node_modules).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");

function bundledPackages(): string[] {
  const found = new Set<string>();
  for (const f of readdirSync(dist).filter((n) => n.endsWith(".cjs"))) {
    const text = readFileSync(join(dist, f), "utf8");
    // esbuild marks each bundled module with a "// <path>/node_modules/<pkg>/..." comment
    for (const m of text.matchAll(/^\/\/ [^\n]*?node_modules\/((?:@[^/\n]+\/)?[^/\n]+)\//gm)) found.add(m[1]!);
  }
  return [...found].sort();
}

test("THIRD_PARTY_NOTICES lists every bundled package with its licence text", () => {
  const notices = readFileSync(join(dist, "THIRD_PARTY_NOTICES"), "utf8");
  const pkgs = bundledPackages();
  assert.ok(pkgs.length >= 3, `expected bundled third-party packages, found ${pkgs.join(",")}`);
  for (const name of ["@modelcontextprotocol/sdk", "zod", "ws"]) assert.ok(pkgs.includes(name), `${name} is bundled`);
  for (const name of pkgs) {
    assert.match(notices, new RegExp(`^${name.replace(/[/.]/g, "\\$&")}@\\d`, "m"), `${name} has a section`);
  }
  assert.match(notices, /Permission is hereby granted, free of charge/, "contains full MIT text");
  assert.ok(!/^NO LICENCE FILE/m.test(notices), "every package has its licence file");
});
