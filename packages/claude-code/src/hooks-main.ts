import { handleHook, realDeps } from "./hooks.ts";

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d: string) => { raw += d; });
process.stdin.on("end", () => {
  void (async () => {
    let payload: unknown = null;
    try { payload = JSON.parse(raw); } catch { /* not ours */ }
    const out = await handleHook(payload, realDeps());
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
    process.exit(0);
  })();
});
