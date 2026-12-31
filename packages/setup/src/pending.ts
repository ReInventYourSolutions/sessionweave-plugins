// The request in progress: `~/.sessionweave/remote/pending-login.json`, and the saved config next to it.
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath, writePrivateFile } from "@sessionweave/remote-core";
import { brokerAddress } from "./api.ts";

export interface Waiting {
  broker_url: string; state: "waiting"; device_code: string; user_code: string | null;
  verification_url: string | null; expires_at_ms: number;
}
export interface Collected {
  broker_url: string; state: "collected"; token: string; token_id: string; account_id: string; account_name: string;
  collected_at_ms: number;
}
export type Pending = Waiting | Collected;

const FILE = "pending-login.json";
const pendingPath = (home: string): string => join(dirname(configPath({ home })), FILE);

export function readPending(home: string): Pending | null {
  try {
    const v = JSON.parse(readFileSync(pendingPath(home), "utf8"));
    const text = (...keys: string[]) => keys.every((k) => typeof v[k] === "string");
    if (!text("broker_url")) return null;
    brokerAddress(v.broker_url);
    if (v.state === "waiting" && text("device_code")) return v as Waiting;
    if (v.state === "collected" && text("token", "token_id", "account_id", "account_name")) return v as Collected;
  } catch { /* missing or damaged: there is none */ }
  return null;
}

export function writePending(pending: Pending, home: string): void {
  writePrivateFile(FILE, JSON.stringify(pending), { home });
}

export function deletePending(home: string): void {
  rmSync(pendingPath(home), { force: true });
}

/** The same request, waiting or approved, as the one read before. */
export function samePending(now: Pending | null, before: Pending): boolean {
  if (now?.state === "waiting") return before.state === "waiting" && now.device_code === before.device_code;
  return now?.state === "collected" && before.state === "collected" && now.token === before.token;
}

/**
 * The pending request, for a command that acts on it. A collected token that is already the saved one (a stop between
 * the two writes) is in use: its file is deleted, and it comes back as `inUse`, never to be revoked.
 */
export function currentPending(home: string): { pending: Pending | null; inUse?: Collected } {
  const pending = readPending(home);
  if (pending?.state !== "collected" || pending.token !== readSaved(home).token) return { pending };
  deletePending(home);
  return { pending: null, inUse: pending };
}

/** What the config file holds now, whatever SW_URL and SW_ACCOUNT_TOKEN say. */
export function readSaved(home: string): { brokerUrl: string; token: string } {
  let file: { broker_url?: unknown; account_token?: unknown } = {};
  try {
    file = JSON.parse(readFileSync(configPath({ home }), "utf8")) ?? {};
  } catch { /* missing or damaged */ }
  const brokerUrl = typeof file.broker_url === "string" ? file.broker_url.trim() : "";
  const token = typeof file.account_token === "string" ? file.account_token.trim() : "";
  return { brokerUrl, token: /^[!-~]+$/.test(token) ? token : "" };
}
