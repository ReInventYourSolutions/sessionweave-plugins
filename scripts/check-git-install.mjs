// What `pi install git:github.com/ReInventYourSolutions/sessionweave-plugins` does, in a scratch directory:
// a fresh checkout of the COMMITTED files, `npm install --omit=dev --legacy-peer-deps` (no typescript, no build),
// then load the pi extension. Fails when the committed core `dist/` is missing or the extension cannot be loaded.
// Usage: node scripts/check-git-install.mjs   (from the repository root; uses `git clone --local` of HEAD)
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "sw-git-install-"));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "inherit", "inherit"], env: process.env });
try {
  const clone = join(work, "clone");
  run("git", ["clone", "--quiet", "--local", root, clone], work);
  run("npm", ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"], clone);
  // pi supplies typebox and its own API at runtime; a stand-in keeps this check self-contained.
  run("npm", ["install", "--no-save", "--no-package-lock", "--no-audit", "--no-fund", "--legacy-peer-deps", "--omit=dev", "typebox"], clone);
  const probe = join(clone, "probe.mjs");
  writeFileSync(probe, `
    const core = await import("@sessionweave/remote-core");
    const ext = await import("./packages/pi/src/extension.ts");
    if (typeof core.RemoteClient !== "function" || typeof core.wrapInbound !== "function") throw new Error("core did not load");
    if (typeof ext.default !== "function" || typeof ext.createExtension !== "function") throw new Error("the pi extension did not load");
    console.log("ok: remote-core and the pi extension load from a production install");
  `);
  run(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", probe], clone);
} finally {
  rmSync(work, { recursive: true, force: true });
}
