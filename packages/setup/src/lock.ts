// One setup command at a time changes the login files. A lock left behind by a stopped command is taken over.
import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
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

/** The locks this process holds now: one with its pid that is not here was left by an earlier process. */
const held = new Set<string>();

/** `fn` runs alone among the setup commands of this home. The directory must exist. */
export async function withLock<T>(io: Io, fn: () => T | Promise<T>): Promise<T> {
  const dir = dirname(configPath({ home: io.home }));
  const file = join(dir, "setup.lock");
  const mine = JSON.stringify({ pid: process.pid, host: io.hostname, at: io.now(), id: randomUUID() });
  for (let waited = 0; ; waited += STEP_MS) {
    try {
      writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    removeIfStale(io, file);
    // Every turn counts and sleeps, whatever the lock turns out to be: this loop always ends.
    if (waited >= PATIENCE_MS) {
      throw new Busy(`Another SessionWeave setup command is running on this machine. Try again in a moment. If none is, delete "${file}"`);
    }
    await io.sleep(STEP_MS);
  }
  held.add(mine);
  try {
    sweep(dir);
    return await fn();
  } finally {
    held.delete(mine);
    if (read(file) === mine) rmSync(file, { force: true });
  }
}

/** Null when it cannot be read, for whatever reason. */
function read(file: string): string | null {
  try { return readFileSync(file, "utf8"); } catch { return null; }
}

/** Removes a lock whose owner is dead or too old. What cannot be read or understood is judged by the file's age. */
function removeIfStale(io: Io, file: string): void {
  try {
    const content = read(file);
    const age = Math.abs(Date.now() - lstatSync(file).mtimeMs);
    let stale: boolean;
    if (content === null) {
      stale = age > STALE_MS;
    } else {
      try {
        const { pid, host, at } = JSON.parse(content);
        if (!(Number.isInteger(pid) && pid > 0 && typeof host === "string" && typeof at === "number")) throw new Error("damaged");
        // A pid says something on its own host only. The age is absolute: a clock set back must not block.
        stale = Math.abs(io.now() - at) > STALE_MS ||
          (host === io.hostname && (!alive(pid) || (pid === process.pid && !held.has(content))));
      } catch {
        stale = age > DAMAGED_MS;
      }
    }
    if (stale && read(file) === content) unlinkSync(file);
  } catch { /* gone, or it cannot be removed: the next turn tries again */ }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Temporary files of a stopped write: they may hold a token. Only old ones, so that a command whose lock was taken over
 * does not lose the file it is writing.
 */
function sweep(dir: string): void {
  for (const name of readdirSync(dir)) {
    if (!/^(pending-login|config)\.json\.[0-9a-f]+\.tmp$/.test(name)) continue;
    try {
      if (Date.now() - lstatSync(join(dir, name)).mtimeMs > STALE_MS) rmSync(join(dir, name), { force: true });
    } catch { /* gone meanwhile */ }
  }
}
