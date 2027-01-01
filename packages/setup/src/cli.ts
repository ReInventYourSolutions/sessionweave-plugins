#!/usr/bin/env node
// Entry point. It must load on an old Node: everything that needs Node 22 is imported after the version check.
import { start } from "./start.ts";

void start(
  process.versions.node,
  (text) => process.stderr.write(text),
  async () => (await import("./main.ts")).runProcess(),
).then((code) => { process.exitCode = code; });
