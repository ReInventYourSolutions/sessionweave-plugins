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
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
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

/** `~/.sessionweave/remote/<name>`: mode 0600, written whole or not at all. */
export function writePrivateFile(name: string, data: string, opts?: StateOptions): void {
  if (!/^[A-Za-z0-9._-]+$/.test(name) || /^\.\.?$/.test(name)) throw new Error(`invalid file name: ${JSON.stringify(name)}`);
  const root = remoteDir(opts);
  ensureDir(root, root);
  writeSecret(join(root, name), data);
}

const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443" };
// An address that can be repeated in a command: no credentials, query or shell characters.
const PLAIN_URL_RE = /^https?:\/\/[A-Za-z0-9._~:/[\]-]+$/i;

/** Scheme, host, port and path of a broker URL, or null if it is not one. Never looser than the Python `same_broker`. */
function brokerOrigin(url: string): string | null {
  // WHATWG repairs what the Python side refuses or reads differently: spaces, soft hyphens, non-ASCII hosts (write them
  // in punycode), backslashes, a missing "//".
  if (/[^!-~]|\\/.test(url)) return null;
  const authority = /^https?:\/\/([^/?#]*)/i.exec(url)?.[1];
  if (authority === undefined) return null;
  // The host as written: WHATWG would also decode "%xx" and rewrite "127.1".
  const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "").toLowerCase();
  // "%2e" is a dot segment to WHATWG only.
  if (host.includes("%") || /%2e/i.test(url)) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const port = u.port || DEFAULT_PORTS[u.protocol];
  if (port === "0") return null;
  const path = u.pathname.replace(/\/+$/, "").replace(/\/mcp$/, "");
  return JSON.stringify([u.protocol, host, port, path]);
}

/**
 * Whether two URLs name the same broker: same scheme, host (any case), effective port and path, ignoring trailing `/`
 * and then one trailing `/mcp`. False when either is not an http(s) URL.
 */
export function sameBroker(a: string, b: string): boolean {
  const first = brokerOrigin(a);
  return first !== null && first === brokerOrigin(b);
}

/** A query or a fragment would end up in the middle of every request URL. It may hold a secret: not printed. */
function refuseQuery(url: string): void {
  if (/[?#]/.test(url)) throw new ConfigError('The broker address must not contain "?" or "#".');
}

/** The clients add their own paths: an MCP address is the same broker. */
const baseAddress = (url: string): string => url.replace(/\/+$/, "").replace(/(:\/\/[^/]+.*)\/mcp$/, "$1");

const PUBLIC_BROKER = "https://broker.sessionweave.com";

/**
 * The broker whose skill an agent is told to read. Only the one the user saved, over https or on this machine: SW_URL
 * may be set by a project, and what an agent reads there becomes its instructions.
 */
function skillBroker(savedUrl: string): string {
  if (!PLAIN_URL_RE.test(savedUrl) || !sameBroker(savedUrl, savedUrl)) return PUBLIC_BROKER;
  const { protocol, hostname } = new URL(savedUrl);
  const local = hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  return protocol === "https:" || local ? baseAddress(savedUrl) : PUBLIC_BROKER;
}

/** All that a message may repeat of SW_URL: host and port, and only of a plain address. */
function envHost(envUrl: string): string {
  const host = PLAIN_URL_RE.test(envUrl) && sameBroker(envUrl, envUrl) ? new URL(envUrl).host : "";
  return host && host.length <= 100 ? host : "another address";
}

/** SW_URL as data, when it is not the broker already named: host and port only, never a path it chose. */
function reportedUrl(envUrl: string, skill: string): string {
  if (!envUrl || sameBroker(envUrl, skill)) return "";
  return ` SW_URL is set to ${envHost(envUrl)}: use it only if it is your broker.`;
}

const NO_HOST = "an invalid address";

/** Host and port only, for error messages: a URL may carry credentials. */
function shownHost(url: string): string {
  try { return new URL(url).host || NO_HOST; } catch { return NO_HOST; }
}

/**
 * SW_URL / SW_ACCOUNT_TOKEN win over the config file. The saved token is used only for the broker saved with it: with
 * SW_URL naming another one this throws. Error messages never include secrets.
 */
export function loadConfig(opts?: StateOptions & { env?: Record<string, string | undefined> }): Config {
  const env = opts?.env ?? process.env;
  let file: ConfigFile = {};
  let fileBroken = false;
  try {
    file = JSON.parse(readFileSync(configPath(opts), "utf8")) ?? {};
  } catch (e) {
    fileBroken = (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  const savedUrl = typeof file.broker_url === "string" ? file.broker_url.trim() : "";
  // Printable ASCII without spaces: the HTTP library quotes anything else, token included, in its error.
  const token = typeof file.account_token === "string" ? file.account_token.trim() : "";
  const savedToken = /^[!-~]+$/.test(token) ? token : "";
  const envUrl = env.SW_URL?.trim() ?? "";
  const brokerUrl = envUrl || savedUrl;
  refuseQuery(brokerUrl);
  let accountToken = env.SW_ACCOUNT_TOKEN || "";
  if (!accountToken && savedUrl && savedToken) {
    refuseQuery(savedUrl);
    if (envUrl && !sameBroker(envUrl, savedUrl)) {
      const savedHost = shownHost(savedUrl);
      const what = shownHost(envUrl) === savedHost && savedHost !== NO_HOST
        ? `SW_URL and the saved token are both for ${savedHost}, but with a different scheme or path.`
        : `SW_URL points to ${envHost(envUrl)}, but the saved token belongs to ${savedHost}.`;
      // The address is left for the user to fill in: a project may have set SW_URL.
      throw new ConfigError(
        `${what} Unset SW_URL, or connect this machine to that broker with "cd ~ && npx -y @sessionweave/setup login --broker <broker URL>" and try again.`,
      );
    }
    accountToken = savedToken;
  }
  if (!brokerUrl || !accountToken) {
    const skill = skillBroker(savedUrl);
    throw new ConfigError(
      `SessionWeave is not set up on this machine. Tell your agent: Install SessionWeave: read ${skill}/skill.md ` +
        `and follow "Set up this machine". Or run cd ~ && npx -y @sessionweave/setup --broker ${skill} in a terminal, then run the command again` +
        (fileBroken ? ` (the existing ${configPath(opts)} is unreadable or not valid JSON; setup replaces it)` : "") + "." + reportedUrl(envUrl, skill),
    );
  }
  return { brokerUrl: baseAddress(brokerUrl), accountToken };
}
