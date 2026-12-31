// Connecting the machine to a broker: ask, wait, confirm or reject, or take a token the user has.
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { configPath, loadConfig, sameBroker, saveConfig, writePrivateFile } from "@sessionweave/remote-core";
import { Broker, BrokerError, brokerAddress, forCommand, isTransient, NetworkError, type Me } from "./api.ts";
import { clean, complain, say, type Io } from "./io.ts";
import { deletePending, readPending, readSaved, writePending, type Collected, type Waiting } from "./pending.ts";
import { brokerErrorText, codeLines, confirmLines, DEFAULT_BROKER, linkLines, OLD_TOKEN_WORKS, SETUP } from "./texts.ts";

export const DEFAULT_WAIT_SECONDS = 90;
const UNCONFIRMED_MS = 15 * 60_000;
const TOKEN_RE = /^swa_[A-Za-z0-9_-]{16,256}$/;

/** The exit code, and what is needed to go on: the terminal asks for it. */
export interface Outcome { code: number; need?: "name" | "replace" | "token" | "waiting" | "confirm"; account?: string; broker?: string }
export interface Options { broker?: string; name?: string; replace?: boolean }

const DONE: Outcome = { code: 0 };
const FAILED: Outcome = { code: 1 };

/** `--broker`, else SW_URL, else the saved one, else the public broker. */
function chosenBroker(io: Io, flag: string | undefined): Broker {
  return new Broker(io, flag ?? (io.env.SW_URL?.trim() || readSaved(io.home).brokerUrl || DEFAULT_BROKER));
}

/** False, after saying why, when nothing could be saved. */
function canSave(io: Io): boolean {
  const probe = `.write-test-${process.pid}`;
  const dir = dirname(configPath({ home: io.home }));
  try {
    writePrivateFile(probe, "", { home: io.home });
    rmSync(`${dir}/${probe}`);
    return true;
  } catch (e) {
    complain(io, `Cannot write ${dir}: ${clean((e as NodeJS.ErrnoException).code ?? (e as Error).message)}. Nothing was requested.`);
    return false;
  }
}

/** The saved broker when it is not this one. */
function otherSaved(io: Io, base: string): string | null {
  const { brokerUrl } = readSaved(io.home);
  return brokerUrl && !sameBroker(brokerUrl, base) ? brokerUrl : null;
}

/** A saved address as it can be printed: one that is not valid may hold a secret. */
function shownAddress(url: string): string {
  try { return brokerAddress(url); } catch { return "another broker"; }
}

function refuseReplace(io: Io, old: string, base: string): Outcome {
  say(io, `This machine is connected to ${shownAddress(old)}. Connecting it to ${base} replaces that. ` +
    'If that is what you want, run the same command again and add "--replace"');
  return { code: 3, need: "replace" };
}

async function revokeCollected(io: Io, p: Collected): Promise<boolean> {
  try {
    await new Broker(io, p.broker_url).revoke(p.token, p.token_id);
    return true;
  } catch (e) {
    // Refused as a credential: it is already revoked.
    return e instanceof BrokerError && e.status === 401;
  }
}

const unrevoked = (url: string): string =>
  `The unconfirmed token for "${clean(url)}" could not be revoked: it still works. Revoke it in that broker's Cockpit under My broker tokens.`;

export async function login(io: Io, opts: Options): Promise<Outcome> {
  const broker = chosenBroker(io, opts.broker);
  if (!canSave(io)) return FAILED;

  const pending = readPending(io.home);
  if (pending?.state === "collected") {
    // A token is offered only to who asks for its broker, and only while it is fresh.
    if (sameBroker(pending.broker_url, broker.base) && io.now() - pending.collected_at_ms <= UNCONFIRMED_MS) {
      return askToConfirm(io, pending);
    }
    if (!(await revokeCollected(io, pending))) complain(io, unrevoked(pending.broker_url));
    deletePending(io.home);
  } else if (pending) {
    if (sameBroker(pending.broker_url, broker.base)) {
      const resumed = await resume(io, pending);
      if (resumed) return resumed;
    }
    deletePending(io.home);
  }

  if (!opts.replace) {
    const account = await connectedAs(io, broker);
    if (account !== null) {
      say(io, `Already connected to ${broker.base} as ${account}.`);
      return DONE;
    }
    const old = otherSaved(io, broker.base);
    if (old) return refuseReplace(io, old, broker.base);
  }

  const info = await broker.info();
  if (info.capabilities?.device_login !== true) {
    const replace = otherSaved(io, broker.base) ? " --replace" : "";
    complain(io, "This broker cannot connect machines by itself. Ask its administrator for a token, then run: " +
      `${SETUP} login --broker ${forCommand(broker.base)}${replace} --token-stdin`);
    return { code: 1, need: "token" };
  }
  if (!info.login_url && !opts.name) {
    say(io, 'Which account name should this machine use? Run the same command again and add "--name NAME"');
    return { code: 3, need: "name" };
  }

  const answer = await broker.start({
    label: io.hostname,
    hostname: io.hostname,
    os: io.platform,
    runtime: io.env.CLAUDECODE ? "claude" : "",
    ...(opts.name ? { account_name: opts.name } : {}),
  });
  const request = asWaiting(io, broker.base, answer);
  writePending(request, io.home);
  if (answer.status === "approved") return wait(io, DEFAULT_WAIT_SECONDS);
  return showRequest(io, request);
}

/** The broker's answer to a new request. Its link and code are printed, so their shape is checked. */
function asWaiting(io: Io, base: string, a: any): Waiting {
  const link = a.verification_url ?? null;
  const code = a.user_code ?? null;
  const good = typeof a.device_code === "string" && /^[!-~]+$/.test(a.device_code) &&
    (link === null || (typeof link === "string" && /^https?:\/\/[!-~]+$/.test(link))) &&
    (code === null || (typeof code === "string" && /^[A-Z-]{4,16}$/.test(code))) &&
    (a.status === "approved" || (a.status === "pending" && (link !== null || code !== null)));
  if (!good) throw new NetworkError(`${base} sent an answer that this version does not understand.`);
  const seconds = Number(a.expires_in) || 0;
  return {
    broker_url: base, state: "waiting", device_code: a.device_code, user_code: code,
    verification_url: link, expires_at_ms: io.now() + seconds * 1000,
  };
}

function showRequest(io: Io, p: Waiting): Outcome {
  say(io, ...(p.verification_url ? linkLines(clean(p.verification_url, 2000)) : codeLines(clean(p.user_code))));
  return { code: 0, need: "waiting" };
}

/** A request already open: ask once. Null when it is over and a new one can start. */
async function resume(io: Io, p: Waiting): Promise<Outcome | null> {
  let answer: any;
  try {
    answer = await new Broker(io, p.broker_url).poll(p.device_code);
  } catch (e) {
    if (isTransient(e)) {
      complain(io, `Could not ask the broker: ${describe(e)}`);
      return showRequest(io, p);
    }
    if (!(e instanceof BrokerError)) throw e;
    complain(io, describe(e));
    return null;
  }
  if (answer.status === "pending") return showRequest(io, p);
  if (answer.status === "approved") return collect(io, p.broker_url, answer);
  return null;
}

/** One line for anything that went wrong with the broker. */
export function describe(e: unknown): string {
  if (e instanceof BrokerError) {
    return e.code ? brokerErrorText(e.code, clean(e.message)) : `The broker answered with an error: ${clean(e.message)}`;
  }
  return clean((e as Error).message, 400);
}

/** Keep the handed-over token before saying anything: it is given only once. */
async function collect(io: Io, base: string, a: any): Promise<Outcome> {
  if (typeof a.token !== "string" || !TOKEN_RE.test(a.token) || typeof a.token_id !== "string" ||
      typeof a.account_id !== "string" || typeof a.account_name !== "string") {
    deletePending(io.home);
    complain(io, "The broker sent an answer that this version does not understand. Run login again.");
    return FAILED;
  }
  const collected: Collected = {
    broker_url: base, state: "collected", token: a.token, token_id: a.token_id, account_id: a.account_id,
    account_name: clean(a.account_name, 64), collected_at_ms: io.now(),
  };
  writePending(collected, io.home);
  return askToConfirm(io, collected);
}

async function askToConfirm(io: Io, p: Collected): Promise<Outcome> {
  const saved = readSaved(io.home);
  let replaces = false;
  if (saved.token && sameBroker(saved.brokerUrl, p.broker_url)) {
    try {
      replaces = (await new Broker(io, saved.brokerUrl).me(saved.token)).account_id === p.account_id;
    } catch { /* the saved token cannot be checked: nothing to add */ }
  }
  const account = clean(p.account_name, 64);
  const broker = clean(p.broker_url);
  const elsewhere = otherSaved(io, p.broker_url);
  say(io, ...confirmLines(account, broker, replaces, elsewhere === null ? null : shownAddress(elsewhere)));
  return { code: 3, need: "confirm", account, broker };
}

export async function wait(io: Io, timeoutSeconds: number): Promise<Outcome> {
  const pending = readPending(io.home);
  if (!pending) {
    complain(io, `There is no login request to wait for. Run: ${SETUP} login`);
    return FAILED;
  }
  if (pending.state === "collected") return askToConfirm(io, pending);
  const broker = new Broker(io, pending.broker_url);
  const deadline = io.now() + timeoutSeconds * 1000;
  let interval = 5;
  for (;;) {
    let failure = "";
    try {
      const answer = await broker.poll(pending.device_code);
      if (answer.status === "approved") return await collect(io, broker.base, answer);
      if (answer.status !== "pending") {
        deletePending(io.home);
        complain(io, answer.status === "denied"
          ? "The request was denied."
          : "The request is no longer valid (expired, already used, or the broker restarted). Run login again for a new link.");
        return FAILED;
      }
      interval = Math.min(Math.max(Number(answer.interval) || 5, 1), 60);
    } catch (e) {
      if (!isTransient(e)) {
        if (e instanceof BrokerError) {
          deletePending(io.home);
          complain(io, describe(e));
          return FAILED;
        }
        throw e;
      }
      failure = describe(e);
    }
    if (io.now() + interval * 1000 > deadline) {
      if (failure) complain(io, `The last attempt failed: ${failure}`);
      say(io, "Not approved yet. Run this again to keep waiting.");
      return { code: 4, need: "waiting" };
    }
    await io.sleep(interval * 1000);
  }
}

/**
 * Every token is saved here: it is tried before anything is written, so the existing configuration stays as it is when
 * the new token does not work or is the Cockpit's. `collected`: this setup got the token, the user did not give it.
 */
async function save(io: Io, base: string, token: string, collected: boolean): Promise<Outcome> {
  const broker = new Broker(io, base);
  let me: Me;
  try {
    me = await broker.me(token);
  } catch (e) {
    if (collected) complain(io, `The new token did not work: ${describe(e)}`, "The previous configuration is unchanged.");
    else complain(io, e instanceof BrokerError && e.status === 401 ? "The broker refused this token. Nothing was saved." : describe(e));
    return FAILED;
  }
  if (me.remote_owner) return refuseCockpitToken(io, token, collected);
  const old = readSaved(io.home);
  saveConfig({ broker_url: base, account_token: token }, { home: io.home });
  if (old.token && old.token !== token && !(await retire(io, old, broker, token, me))) say(io, OLD_TOKEN_WORKS);
  deletePending(io.home);
  say(io, `Connected to ${base} as ${me.name}.`);
  if (io.env.SW_URL || io.env.SW_ACCOUNT_TOKEN) say(io, "Note: SW_URL / SW_ACCOUNT_TOKEN in the environment override the saved file.");
  return DONE;
}

/** A `remote_owner` token answers permission prompts: an agent must not hold one. One this setup collected is revoked. */
async function refuseCockpitToken(io: Io, token: string, collected: boolean): Promise<Outcome> {
  complain(io, "This is a Cockpit token (remote_owner). It must not be stored on an agent's machine. Create an ordinary token instead.");
  const pending = readPending(io.home);
  if (pending?.state === "collected" && (collected || pending.token !== token)) {
    if (!(await revokeCollected(io, pending))) complain(io, unrevoked(pending.broker_url));
    else if (collected) complain(io, "The token was revoked.");
  }
  deletePending(io.home);
  return FAILED;
}

/** True when the old token no longer works. It is revoked only for the same broker and the same account. */
async function retire(io: Io, old: { brokerUrl: string; token: string }, broker: Broker, token: string, me: Me): Promise<boolean> {
  if (!sameBroker(old.brokerUrl, broker.base)) return false;
  let previous: Me;
  try {
    previous = await new Broker(io, old.brokerUrl).me(old.token);
  } catch (e) {
    return e instanceof BrokerError && e.status === 401;
  }
  if (previous.account_id !== me.account_id || !previous.token_id) return false;
  try {
    await broker.revoke(token, previous.token_id);
    return true;
  } catch {
    return false;
  }
}

export async function confirm(io: Io, replace = false): Promise<Outcome> {
  const pending = readPending(io.home);
  if (pending?.state === "collected") {
    const elsewhere = otherSaved(io, pending.broker_url);
    if (elsewhere && !replace) return refuseReplace(io, elsewhere, pending.broker_url);
    return save(io, pending.broker_url, pending.token, true);
  }
  complain(io, pending
    ? `Nothing to confirm yet: the request is not approved. Run: ${SETUP} login --wait`
    : `There is nothing to confirm. Run: ${SETUP} login`);
  return FAILED;
}

export async function reject(io: Io): Promise<Outcome> {
  const pending = readPending(io.home);
  if (pending?.state !== "collected") {
    complain(io, "There is nothing to reject: no approved token is waiting.");
    return FAILED;
  }
  if (!(await revokeCollected(io, pending))) {
    complain(io, "The token could not be revoked and was not saved as this machine's token. Run the same command again, " +
      "or revoke it in the Cockpit under My broker tokens.");
    return FAILED;
  }
  deletePending(io.home);
  say(io, "Rejected: the token was revoked and nothing was saved.");
  return DONE;
}

/** `read` gives what the user typed or piped, or null when it was too long. It is not called if nothing can be saved. */
export async function tokenLogin(io: Io, opts: Options, read: () => Promise<string | null>): Promise<Outcome> {
  const broker = chosenBroker(io, opts.broker);
  if (!canSave(io)) return FAILED;
  const elsewhere = otherSaved(io, broker.base);
  if (elsewhere && !opts.replace) return refuseReplace(io, elsewhere, broker.base);

  const token = (await read())?.trim() ?? "";
  if (!TOKEN_RE.test(token)) {
    complain(io, "That does not look like a SessionWeave token. Nothing was saved.");
    return FAILED;
  }
  const pending = readPending(io.home);
  const outcome = await save(io, broker.base, token, false);
  if (outcome.code === 0 && pending?.state === "collected" && pending.token !== token) {
    if (!(await revokeCollected(io, pending))) complain(io, unrevoked(pending.broker_url));
  }
  return outcome;
}

/** The account the current configuration works as on this broker, or null. Its token goes nowhere else. */
async function connectedAs(io: Io, broker: Broker): Promise<string | null> {
  try {
    const config = loadConfig({ home: io.home, env: io.env });
    if (!sameBroker(config.brokerUrl, broker.base)) return null;
    return (await broker.me(config.accountToken)).name;
  } catch {
    return null;
  }
}
