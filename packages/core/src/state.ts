import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** `permissions`: whether Cockpit approval was on; a resume must not turn it on again. Absent in older files (treat as off). */
export interface PersistedState { remote_session_id: string; reclaim_token: string; permissions?: boolean }
export interface StateOptions { /** Home directory; injectable for tests. Defaults to os.homedir(). */ home?: string }
export interface Config { brokerUrl: string; accountToken: string }
export interface ConfigFile { broker_url?: string; account_token?: string }

export class ConfigError extends Error {
  constructor(message: string) { super(message); this.name = "ConfigError"; }
}

const RUNTIME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

function remoteDir(opts?: StateOptions): string {
  return join(opts?.home ?? homedir(), ".sessionweave", "remote");
}

function ensureDir(dir: string, root: string): void {
  // Create and (re)tighten every directory below the home dir that belongs to us.
  const sw = join(root, "..");
  for (const d of [sw, root, dir]) {
    if (!existsSync(d)) mkdirSync(d, { mode: 0o700 });
    chmodSync(d, 0o700);
  }
}

function writeSecret(file: string, data: string): void {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

function fileName(conversationId: string): string {
  const safe = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(conversationId) && !conversationId.includes("..");
  const stem = safe ? conversationId : createHash("sha256").update(conversationId).digest("hex").slice(0, 32);
  return `${stem}.json`;
}

function runtimeDir(runtime: string, opts?: StateOptions): { dir: string; root: string } {
  if (!RUNTIME_RE.test(runtime)) throw new Error(`invalid runtime name: ${JSON.stringify(runtime)}`);
  const root = remoteDir(opts);
  return { root, dir: join(root, runtime) };
}

/** `~/.sessionweave/remote/<runtime>/<conversationId>.json`, or null when absent or unreadable. */
export function loadState(runtime: string, conversationId: string, opts?: StateOptions): PersistedState | null {
  const { dir } = runtimeDir(runtime, opts);
  try {
    const v = JSON.parse(readFileSync(join(dir, fileName(conversationId)), "utf8"));
    if (v && typeof v.remote_session_id === "string" && typeof v.reclaim_token === "string") {
      return {
        remote_session_id: v.remote_session_id, reclaim_token: v.reclaim_token,
        ...(typeof v.permissions === "boolean" ? { permissions: v.permissions } : {}),
      };
    }
  } catch { /* missing or corrupt: start fresh */ }
  return null;
}

export function saveState(runtime: string, conversationId: string, state: PersistedState, opts?: StateOptions): void {
  const { dir, root } = runtimeDir(runtime, opts);
  ensureDir(dir, root);
  writeSecret(join(dir, fileName(conversationId)), JSON.stringify({
    remote_session_id: state.remote_session_id, reclaim_token: state.reclaim_token,
    ...(typeof state.permissions === "boolean" ? { permissions: state.permissions } : {}),
  }));
}

/** Forget a conversation's state (remote control was switched off on purpose). Missing file is fine. */
export function clearState(runtime: string, conversationId: string, opts?: StateOptions): void {
  const { dir } = runtimeDir(runtime, opts);
  rmSync(join(dir, fileName(conversationId)), { force: true });
}

export function configPath(opts?: StateOptions): string { return join(remoteDir(opts), "config.json"); }

/** Written by the skill setup: `{broker_url, account_token}`, mode 0600. */
export function saveConfig(cfg: ConfigFile, opts?: StateOptions): void {
  const root = remoteDir(opts);
  ensureDir(root, root);
  writeSecret(configPath(opts), JSON.stringify({ broker_url: cfg.broker_url, account_token: cfg.account_token }, null, 2));
}

/** SW_URL / SW_ACCOUNT_TOKEN win over the config file. Error messages never include secrets. */
export function loadConfig(opts?: StateOptions & { env?: Record<string, string | undefined> }): Config {
  const env = opts?.env ?? process.env;
  let file: ConfigFile = {};
  let fileBroken = false;
  try {
    file = JSON.parse(readFileSync(configPath(opts), "utf8")) ?? {};
  } catch (e) {
    fileBroken = (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  const brokerUrl = env.SW_URL || (typeof file.broker_url === "string" ? file.broker_url : "");
  const accountToken = env.SW_ACCOUNT_TOKEN || (typeof file.account_token === "string" ? file.account_token : "");
  if (!brokerUrl || !accountToken) {
    throw new ConfigError(
      "SessionWeave remote control is not set up on this machine. Open the Cockpit → Remote sessions → Connect an agent, " +
        "paste the line it gives you in a terminal on this machine, then run the command again" +
        (fileBroken ? ` (the existing ${configPath(opts)} is unreadable or not valid JSON; the pasted line replaces it)` : "") + ".",
    );
  }
  return { brokerUrl: brokerUrl.replace(/\/+$/, ""), accountToken };
}
