// Preloaded into a real run of the command: it is killed just before its STOP_AT-th write, delete or request.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const at = Number(process.env.STOP_AT);
let step = 0;
function stopping(target, name) {
  const real = target[name];
  target[name] = function (...args) {
    if (++step === at) process.kill(process.pid, "SIGKILL");
    return real.apply(this, args);
  };
}
for (const name of ["writeFileSync", "renameSync", "rmSync"]) stopping(fs, name);
syncBuiltinESMExports();
stopping(globalThis, "fetch");
