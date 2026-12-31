// One setup command at a time changes the login files. A lock left behind by a stopped command is taken over.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath } from "@sessionweave/remote-core";
import type { Io } from "./io.ts";

/** Longer than any command holds it: `--wait` releases it between two polls. */
const STALE_MS = 600_000;
const PATIENCE_MS = 60_000;
const STEP_MS = 100;
/** A file that cannot be parsed may be one that is being written. */
const DAMAGED_MS = 2_000;

export class Busy extends Error {}

/** `fn` runs alone among the setup commands of this home. The directory must exist. */
export async function withLock<T>(io: Io, fn: () => T | Promise<T>): Promise<T> {
  const dir = dirname(configPath({ home: io.home }));
  const file = join(dir, "setup.lock");
  const mine = JSON.stringify({ pid: process.pid, at: io.now(), id: randomUUID() });
  for (let waited = 0; ; waited += STEP_MS) {
    try {
      writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (takeOver(io, file)) continue;
    if (waited >= PATIENCE_MS) throw new Busy("Another SessionWeave setup command is running on this machine. Try again in a moment.");
    await io.sleep(STEP_MS);
  }
  try {
    sweep(dir);
    return await fn();
  } finally {
    if (read(file) === mine) rmSync(file, { force: true });
  }
}

function read(file: string): string | null {
  try { return readFileSync(file, "utf8"); } catch { return null; }
}

/** True when the lock is free now: it was gone, or its owner is dead or too old. */
function takeOver(io: Io, file: string): boolean {
  const content = read(file);
  if (content === null) return true;
  let stale: boolean;
  try {
    const { pid, at } = JSON.parse(content);
    if (!(Number.isInteger(pid) && pid > 0 && typeof at === "number")) throw new Error("damaged");
    stale = !alive(pid) || io.now() - at > STALE_MS;
  } catch {
    try { stale = Date.now() - statSync(file).mtimeMs > DAMAGED_MS; } catch { return true; }
  }
  if (!stale || read(file) !== content) return false;
  rmSync(file, { force: true });
  return true;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Temporary files of a stopped write of the pending file: they may hold a token. */
function sweep(dir: string): void {
  for (const name of readdirSync(dir)) {
    if (/^pending-login\.json\.[0-9a-f]+\.tmp$/.test(name)) rmSync(join(dir, name), { force: true });
  }
}
