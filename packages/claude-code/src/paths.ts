import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export interface PathOpts { /** Home directory; injectable for tests. */ home?: string }

/** What the SessionStart hook learned about the running Claude Code session. */
export interface CurrentSession {
  session_id: string;
  transcript_path?: string;
  cwd?: string;
  /** SessionStart source: startup | resume | clear | compact | fork */
  source?: string;
  claude_pid: number;
}

/** `~/.sessionweave/remote/claude`, private to the user. */
export function claudeDir(opts?: PathOpts): string {
  return join(opts?.home ?? homedir(), ".sessionweave", "remote", "claude");
}

/** Creates `~/.sessionweave/remote/claude` (0700, every level) when missing; returns it. */
export function ensureDir(opts?: PathOpts): string {
  const home = opts?.home ?? homedir();
  for (const d of [join(home, ".sessionweave"), join(home, ".sessionweave", "remote"), claudeDir(opts)]) {
    if (!existsSync(d)) mkdirSync(d, { mode: 0o700 });
    chmodSync(d, 0o700);
  }
  return claudeDir(opts);
}

const currentFile = (pid: number, opts?: PathOpts) => join(claudeDir(opts), `current-${pid}.json`);
export const socketPath = (pid: number, opts?: PathOpts) => join(claudeDir(opts), `sock-${pid}`);

export function writeCurrent(pid: number, data: Omit<CurrentSession, "claude_pid">, opts?: PathOpts): void {
  ensureDir(opts);
  const file = currentFile(pid, opts);
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...data, claude_pid: pid }), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function readCurrent(pid: number, opts?: PathOpts): CurrentSession | null {
  try {
    const v = JSON.parse(readFileSync(currentFile(pid, opts), "utf8"));
    if (v && typeof v.session_id === "string" && v.session_id) {
      return {
        session_id: v.session_id, claude_pid: pid,
        ...(typeof v.transcript_path === "string" ? { transcript_path: v.transcript_path } : {}),
        ...(typeof v.cwd === "string" ? { cwd: v.cwd } : {}),
        ...(typeof v.source === "string" ? { source: v.source } : {}),
      };
    }
  } catch { /* missing or corrupt */ }
  return null;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

/** Remove current-/sock- files of Claude processes that no longer exist. */
export function cleanStale(opts?: PathOpts): void {
  let names: string[];
  try { names = readdirSync(claudeDir(opts)); } catch { return; }
  for (const n of names) {
    const m = /^(?:current-(\d+)\.json|sock-(\d+))$/.exec(n);
    const pid = m ? Number(m[1] ?? m[2]) : NaN;
    if (Number.isInteger(pid) && !alive(pid)) rmSync(join(claudeDir(opts), n), { force: true });
  }
}

// ---- finding Claude's pid ----

type Lookup = (pid: number) => { ppid: number; comm: string } | null;
const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ash", "fish"]);

function psLookup(pid: number): { ppid: number; comm: string } | null {
  try {
    const out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const m = /^(\d+)\s+(.+)$/.exec(out);
    if (!m) return null;
    return { ppid: Number(m[1]), comm: m[2]!.split("/").pop()! };
  } catch { return null; }
}

/**
 * The Claude Code process is normally our direct parent (the hook and the channel server are spawned
 * without a shell). If a shell wrapper sits in between, walk up past it.
 */
export function findClaudePid(startPid: number = process.ppid, look: Lookup = psLookup): number {
  let pid = startPid;
  for (let i = 0; i < 4; i++) {
    const info = look(pid);
    if (!info || !SHELLS.has(info.comm.replace(/^-/, ""))) return pid;
    if (info.ppid <= 1) return pid;
    pid = info.ppid;
  }
  return pid;
}

// ---- are channels active in this Claude Code? ----

const CHANNEL_FLAGS = new Set(["--channels", "--dangerously-load-development-channels"]);
const OURS = /^plugin:sessionweave@/;

/**
 * Claude Code gives a channel server no signal that it was registered as a channel (events are dropped silently),
 * so read the launch flags of the parent process instead.
 */
export function parseChannelsArgs(args: string[]): boolean {
  let inFlag = false;
  for (const a of args) {
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      inFlag = CHANNEL_FLAGS.has(name);
      if (inFlag && eq >= 0 && OURS.test(a.slice(eq + 1))) return true;
      continue;
    }
    if (inFlag && OURS.test(a)) return true;
  }
  return false;
}

function readArgs(pid: number): string[] | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    if (raw) return raw.split("\0").filter(Boolean);
  } catch { /* no /proc */ }
  try {
    const out = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out ? out.split(/\s+/) : null;
  } catch { return null; }
}

/** True when `claude` was started with a channels flag that names this plugin. `SW_CLAUDE_CHANNELS=1|0` overrides. */
export function channelsActiveFor(pid: number, env: Record<string, string | undefined> = process.env): boolean {
  if (env.SW_CLAUDE_CHANNELS === "1") return true;
  if (env.SW_CLAUDE_CHANNELS === "0") return false;
  const args = readArgs(pid);
  return args ? parseChannelsArgs(args) : false;
}

/** The last `maxBytes` of a file as text, or null when it cannot be read (the Claude Code transcript can be large). */
export function readTail(path: string, maxBytes = 8 * 1024 * 1024): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } catch { return null; } finally { if (fd !== null) closeSync(fd); }
}
