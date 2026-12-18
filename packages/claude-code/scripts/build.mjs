// Bundles the channel server and the hook runner into self-contained files (core, ws and the MCP SDK
// included): a marketplace install does not run `npm install`, so dist/ is committed and CI checks it is current.
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
await build({
  entryPoints: { channel: join(root, "src/channel-main.ts"), hooks: join(root, "src/hooks-main.ts") },
  outdir: join(root, "dist"),
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  alias: { "@sessionweave/remote-core": join(root, "../core/src/index.ts") },
  // ws loads these natively when present; its JS fallbacks are used otherwise.
  external: ["bufferutil", "utf-8-validate"],
  // keep the notices of the bundled MIT/ISC code (MCP SDK, ws, zod) at the end of each bundle
  legalComments: "eof",
  logLevel: "info",
});
