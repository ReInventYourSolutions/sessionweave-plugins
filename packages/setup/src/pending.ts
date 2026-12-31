// The request in progress: `~/.sessionweave/remote/pending-login.json`, and the saved config next to it.
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath, writePrivateFile } from "@sessionweave/remote-core";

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
    if (v?.state === "waiting" && text("broker_url", "device_code")) return v as Waiting;
    if (v?.state === "collected" && text("broker_url", "token", "token_id", "account_id", "account_name")) return v as Collected;
  } catch { /* missing or damaged: there is none */ }
  return null;
}

export function writePending(pending: Pending, home: string): void {
  writePrivateFile(FILE, JSON.stringify(pending), { home });
}

export function deletePending(home: string): void {
  rmSync(pendingPath(home), { force: true });
}

/** The config file as it is: the parsed values, and the bytes to put back if a new token does not work. */
export function readSaved(home: string): { brokerUrl: string; token: string; raw: Buffer | null } {
  let raw: Buffer | null = null;
  let file: { broker_url?: unknown; account_token?: unknown } = {};
  try {
    raw = readFileSync(configPath({ home }));
    file = JSON.parse(raw.toString("utf8")) ?? {};
  } catch { /* missing or damaged */ }
  const brokerUrl = typeof file.broker_url === "string" ? file.broker_url.trim() : "";
  const token = typeof file.account_token === "string" ? file.account_token.trim() : "";
  return { brokerUrl, token: /^[!-~]+$/.test(token) ? token : "", raw };
}
