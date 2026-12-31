// Connecting the machine to a broker: ask, wait, confirm or reject, or take a token the user has.
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { configPath, loadConfig, sameBroker, saveConfig, writePrivateFile } from "@sessionweave/remote-core";
import { Broker, BrokerError, brokerAddress, forCommand, isTransient, NetworkError, pageAddress, type Me } from "./api.ts";
import { clean, complain, quoted, say, type Io } from "./io.ts";
import { withLock } from "./lock.ts";
import {
  currentPending, deletePending, readPending, readSaved, samePending, writePending, type Collected, type Pending, type Waiting,
} from "./pending.ts";
import {
  brokerErrorText, codeLines, confirmLines, DEFAULT_BROKER, droppedRequest, linkLines, NAME_RULE, OLD_TOKEN_STAYS,
  OLD_TOKEN_WORKS, revokedToken, runAgain, SETUP,
} from "./texts.ts";

export const DEFAULT_WAIT_SECONDS = 90;
const UNCONFIRMED_MS = 15 * 60_000;
const TOKEN_RE = /^swa_[A-Za-z0-9_-]{16,256}$/;
const USER_CODE = "[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}";
const USER_CODE_RE = new RegExp(`^${USER_CODE}$`);
// `<login_url>#code=XXXX-XXXX&broker=<id>` and nothing else. The login_url is http(s), without user name or query, in
// characters that a shell leaves alone unquoted.
const LINK_RE = new RegExp(
  `^https?://[A-Za-z0-9._-]+(:\\d+)?(/[A-Za-z0-9._~:/%+,=@-]*)?#code=${USER_CODE}&broker=[A-Za-z0-9_-]+$`);
const MAX_LINK = 1000;
/** The broker's rule, applied to the name with whitespace runs as one space. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,63}$/;

/**
 * The exit code, and what is needed to go on: the terminal asks for it. `broker` is the one this run resolved and
 * `request` the approval asked about: the step after the answer uses them and resolves nothing again.
 */
export interface Outcome {
  code: number; need?: "name" | "replace" | "token" | "waiting" | "confirm";
  account?: string; broker?: string; request?: Collected;
}
export interface Options { broker?: string; name?: string; replace?: boolean }

const DONE: Outcome = { code: 0 };
const FAILED: Outcome = { code: 1 };

/** `--broker`, else SW_URL: the broker the caller names. */
function namedBroker(io: Io, flag: string | undefined): string | undefined {
  return flag ?? (io.env.SW_URL?.trim() || undefined);
}

/** The named one, else the one of the pending request, else the saved one, else the public broker. */
export function brokerUrl(io: Io, flag: string | undefined, pending: Pending | null): string {
  return namedBroker(io, flag) ?? pending?.broker_url ?? (readSaved(io.home).brokerUrl || DEFAULT_BROKER);
}

/** The command that starts a new login at this broker. */
export function loginCommand(url: string): string {
  if (sameBroker(url, DEFAULT_BROKER)) return `${SETUP} login`;
  let base: string;
  try { base = brokerAddress(url); } catch { return `${SETUP} login`; }
  return `${SETUP} login --broker ${forCommand(base)}`;
}

/** False, after saying why, when nothing could be written. */
function canSave(io: Io, consequence: string): boolean {
  const probe = `.write-test-${process.pid}`;
  const dir = dirname(configPath({ home: io.home }));
  try {
    writePrivateFile(probe, "", { home: io.home });
    rmSync(`${dir}/${probe}`);
    return true;
  } catch (e) {
    complain(io, `Cannot write ${dir}: ${reason(e)}. ${consequence}`);
    return false;
  }
}

const reason = (e: unknown): string => clean((e as NodeJS.ErrnoException).code ?? (e as Error).message);

const NOT_REQUESTED = "Nothing was requested.";
const NOT_CHANGED = "Nothing was changed.";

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
  say(io, `This machine is connected to ${shownAddress(old)}. Connecting it to ${base} replaces that.` +
    (io.guided ? "" : ' If that is what you want, run the same command again and add "--replace"'));
  return { code: 3, need: "replace", broker: base };
}

/** The broker itself refused the credential: a 401 without its error code may come from anything in between. */
export const refused = (e: unknown): boolean => e instanceof BrokerError && e.status === 401 && e.code !== "";

/** "foreign": a 401 that is not the broker's, said here. It must not leave the user with no way on. */
async function revokeCollected(io: Io, p: Collected): Promise<"revoked" | "failed" | "foreign"> {
  try {
    await new Broker(io, p.broker_url).revoke(p.token, p.token_id);
    return "revoked";
  } catch (e) {
    // Refused as a credential: it is already revoked.
    if (refused(e)) return "revoked";
    if (!(e instanceof BrokerError && e.status === 401)) return "failed";
    complain(io, `${describe(e)} The token is not known to be revoked.`);
    return "foreign";
  }
}

/** Deletes the pending file, unless another command has put something else there since `p` was read. */
function drop(io: Io, p: Pending): void {
  if (samePending(readPending(io.home), p)) deletePending(io.home);
}

/** Another command put a login here since `before` was read: it is used, never written over. Null when there is none. */
async function meanwhile(io: Io, before: Pending | null): Promise<Outcome | null> {
  const now = readPending(io.home);
  if (!now || (before && samePending(now, before))) return null;
  return now.state === "collected" ? askToConfirm(io, now) : showRequest(io, now);
}

const unrevoked = (url: string): string =>
  `The unconfirmed token for "${clean(url)}" could not be revoked: it still works. Revoke it in that broker's Cockpit under My broker tokens.`;

export async function login(io: Io, opts: Options): Promise<Outcome> {
  const named = namedBroker(io, opts.broker);
  if (named !== undefined) brokerAddress(named);
  const name = opts.name?.replace(/\s+/g, " ").trim();
  if (name !== undefined && !NAME_RE.test(name)) {
    complain(io, `This is not an account name. ${NAME_RULE} ${NOT_REQUESTED}`);
    return { code: 2 };
  }
  if (!canSave(io, NOT_REQUESTED)) return FAILED;
  const outcome = await withLock(io, () => request(io, { ...opts, name }));
  // Approved at once: the token is collected as --wait does, which takes the lock itself.
  return outcome === "approved" ? wait(io, DEFAULT_WAIT_SECONDS) : outcome;
}

async function request(io: Io, opts: Options): Promise<Outcome | "approved"> {
  const { pending } = currentPending(io.home);
  const broker = new Broker(io, brokerUrl(io, opts.broker, pending));
  if (pending) {
    const same = sameBroker(pending.broker_url, broker.base);
    if (pending.state === "collected") {
      // A token is offered only to who asks for its broker, and only while it is fresh.
      if (same && io.now() - pending.collected_at_ms <= UNCONFIRMED_MS) return askToConfirm(io, pending);
      const revoked = await revokeCollected(io, pending);
      if (revoked !== "revoked") complain(io, unrevoked(pending.broker_url));
      else if (same) say(io, "The approved token was not confirmed within 15 minutes: it was revoked.");
      else say(io, revokedToken(clean(pending.broker_url)));
    } else if (same) {
      const resumed = await resume(io, pending);
      if (resumed) return resumed;
    } else {
      say(io, droppedRequest(clean(pending.broker_url)));
    }
    const other = await meanwhile(io, pending);
    if (other) return other;
    deletePending(io.home);
  }

  if (!opts.replace) {
    const account = await connectedAs(io, broker);
    if (account !== null) {
      say(io, `Already connected to ${broker.base} as ${quoted(account, 64)}.`);
      return DONE;
    }
    const old = otherSaved(io, broker.base);
    if (old) return refuseReplace(io, old, broker.base);
  }

  const info = await broker.info();
  if (info.capabilities?.device_login !== true) {
    const none = "This broker cannot connect machines by itself. Ask its administrator for a token.";
    if (io.guided) complain(io, none);
    else complain(io, `${none} Do not paste it in the chat: run this yourself in a terminal, where the prompt is hidden:`,
      `  ${tokenCommand(io, broker.base)}`);
    return { code: 1, need: "token", broker: broker.base };
  }
  if (!info.login_url && !opts.name) {
    if (!io.guided) say(io, 'Which account name should this machine use? Run the same command again and add "--name NAME"');
    return { code: 3, need: "name", broker: broker.base };
  }

  let answer: any;
  try {
    answer = await broker.start({
      label: io.hostname,
      hostname: io.hostname,
      os: io.platform,
      runtime: io.env.CLAUDECODE ? "claude" : "",
      ...(opts.name ? { account_name: opts.name } : {}),
    });
  } catch (e) {
    // The name is the one thing here that the user chose.
    if (!(opts.name && e instanceof BrokerError && e.code === "invalid_request")) throw e;
    complain(io, `The broker did not accept the request. ${NAME_RULE}`);
    return FAILED;
  }
  const asked = asWaiting(io, broker.base, answer);
  // If one appeared meanwhile, the request just made is left to expire.
  const other = await meanwhile(io, null);
  if (other) return other;
  writePending(asked, io.home);
  return answer.status === "approved" ? "approved" : showRequest(io, asked);
}

const tokenCommand = (io: Io, base: string): string =>
  `${SETUP} login --broker ${forCommand(base)}${otherSaved(io, base) ? " --replace" : ""} --token-stdin`;

/** The broker's answer to a new request. Its link and code are printed, so their shape is checked. */
function asWaiting(io: Io, base: string, a: any): Waiting {
  const link = a.verification_url ?? null;
  const code = a.user_code ?? null;
  const good = typeof a.device_code === "string" && /^[!-~]+$/.test(a.device_code) &&
    // The link is shown to a user, and may be handed to a shell.
    (link === null || (typeof link === "string" && link.length <= MAX_LINK && LINK_RE.test(link))) &&
    (code === null || (typeof code === "string" && USER_CODE_RE.test(code))) &&
    (a.status === "approved" || (a.status === "pending" && (link !== null || code !== null)));
  if (!good) throw new NetworkError(`${base} sent an answer that this version does not understand.`);
  const seconds = Number(a.expires_in) || 0;
  return {
    broker_url: base, state: "waiting", device_code: a.device_code, user_code: code,
    // Added here: the address reaches the user's browser without passing through the broker.
    verification_url: link === null ? null : `${link}&via=${encodeURIComponent(pageAddress(base))}`,
    expires_at_ms: io.now() + seconds * 1000,
  };
}

function showRequest(io: Io, p: Waiting): Outcome {
  const minutes = Math.max(1, Math.ceil((p.expires_at_ms - io.now()) / 60_000));
  say(io, ...(p.verification_url
    ? linkLines(clean(p.verification_url, 4000), pageAddress(p.broker_url), minutes, io.guided)
    : codeLines(clean(p.user_code), tokenCommand(io, p.broker_url), io.guided)));
  return { code: 0, need: "waiting", broker: p.broker_url };
}

/** One question to the broker. Only an answer of the contract counts: anything else decides nothing. */
async function ask(broker: Broker, deviceCode: string): Promise<any> {
  const a = await broker.poll(deviceCode);
  if (a.status === "pending" || a.status === "denied" || a.status === "expired") return a;
  if (a.status === "approved" && typeof a.token === "string" && TOKEN_RE.test(a.token) && typeof a.token_id === "string" &&
      typeof a.account_id === "string" && typeof a.account_name === "string") return a;
  throw new NetworkError(`${broker.base} did not answer like a SessionWeave broker.`);
}

/** A request already open: ask once. Null when it is over and a new one can start. */
async function resume(io: Io, p: Waiting): Promise<Outcome | null> {
  const broker = new Broker(io, p.broker_url);
  let answer: any;
  try {
    answer = await ask(broker, p.device_code);
  } catch (e) {
    if (isTransient(e)) {
      complain(io, `Could not ask the broker: ${describe(e)}`);
      return showRequest(io, p);
    }
    if (!(e instanceof BrokerError)) throw e;
    complain(io, describe(e, runAgain(io.guided, loginCommand(p.broker_url))));
    return null;
  }
  if (answer.status === "pending") return showRequest(io, p);
  if (answer.status === "approved") return collect(io, p, answer);
  return null;
}

/** One line for anything that went wrong with the broker. */
export function describe(e: unknown, again = `run: ${SETUP} login`): string {
  if (e instanceof BrokerError) {
    if (e.status === 401 && !e.code) return "The answer (HTTP 401) did not come from the broker.";
    if (e.code) return brokerErrorText(e.code, e.status, again);
    const status = `The broker answered with an error: HTTP ${e.status}`;
    return e.message ? `${status}. The broker says: ${quoted(e.message)}` : status;
  }
  return clean((e as Error).message, 400);
}

/** Another command ended or replaced the request while this one was asking about it. */
async function endedElsewhere(io: Io, now: Pending | null): Promise<Outcome> {
  if (now?.state === "collected") return askToConfirm(io, now);
  complain(io, "Another setup command changed the login request. Run this command again.");
  return FAILED;
}

/** The broker ended this request: its file goes, unless it holds another one by now. */
async function end(io: Io, p: Waiting, ...lines: string[]): Promise<Outcome> {
  const now = readPending(io.home);
  if (!samePending(now, p)) return endedElsewhere(io, now);
  deletePending(io.home);
  complain(io, ...lines);
  return FAILED;
}

/** Keep the handed-over token before saying anything: it is given only once. */
async function collect(io: Io, p: Waiting, a: any): Promise<Outcome> {
  const collected: Collected = {
    broker_url: p.broker_url, state: "collected", token: a.token, token_id: a.token_id, account_id: a.account_id,
    account_name: clean(a.account_name, 64), collected_at_ms: io.now(),
  };
  const now = readPending(io.home);
  if (!samePending(now, p)) {
    // There is no place for this token any more.
    if ((await revokeCollected(io, collected)) !== "revoked") complain(io, unrevoked(p.broker_url));
    return endedElsewhere(io, now);
  }
  try {
    writePending(collected, io.home);
  } catch (e) {
    const revoked = (await revokeCollected(io, collected)) === "revoked";
    complain(io, `The approved token could not be kept (${reason(e)}).${revoked ? " It was revoked." : ""}`);
    if (!revoked) complain(io, unrevoked(p.broker_url));
    try { drop(io, p); } catch { /* the same trouble: the request is used up anyway */ }
    complain(io, `When that is solved, ${runAgain(io.guided, loginCommand(p.broker_url))}`);
    return FAILED;
  }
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
  // It is printed between quotes.
  const account = clean(p.account_name, 64).replaceAll('"', "");
  const broker = clean(p.broker_url);
  const elsewhere = otherSaved(io, p.broker_url);
  say(io, ...confirmLines(account, broker, replaces, elsewhere === null ? null : shownAddress(elsewhere), io.guided));
  return { code: 3, need: "confirm", account, broker, request: p };
}

/** This token is already the saved one: a `--confirm` was stopped before it could say so. */
function alreadyInUse(io: Io, p: Collected): Outcome {
  say(io, `Connected to ${clean(p.broker_url)} as ${quoted(p.account_name, 64)}.`,
    "An earlier token of this machine may still be listed in the Cockpit under My broker tokens.");
  return DONE;
}

export async function wait(io: Io, timeoutSeconds: number): Promise<Outcome> {
  const deadline = io.now() + timeoutSeconds * 1000;
  if (!canSave(io, NOT_CHANGED)) return FAILED;
  const first = await withLock(io, async (): Promise<Outcome | Waiting> => {
    const { pending, inUse } = currentPending(io.home);
    if (inUse) return alreadyInUse(io, inUse);
    if (pending?.state === "collected") return askToConfirm(io, pending);
    if (pending) return pending;
    complain(io, `There is no login request to wait for. To start one, ${runAgain(io.guided, loginCommand(brokerUrl(io, undefined, null)))}`);
    return FAILED;
  });
  if ("code" in first) return first;
  const broker = new Broker(io, first.broker_url);
  let interval = 5;
  for (;;) {
    // The lock is held for the question and what follows from the answer, never while sleeping.
    const step = await withLock(io, () => poll(io, broker, first.device_code));
    if ("done" in step) return step.done;
    interval = step.interval ?? interval;
    const left = deadline - io.now();
    if (left <= 0) {
      if (step.failure) complain(io, `The last attempt failed: ${step.failure}`);
      say(io, `Not approved yet. Run ${io.guided ? "the same command" : "this"} again to keep waiting.`);
      return { code: 4, need: "waiting" };
    }
    await io.sleep(Math.min(interval * 1000, left));
  }
}

async function poll(io: Io, broker: Broker, deviceCode: string): Promise<{ done: Outcome } | { interval?: number; failure?: string }> {
  const { pending } = currentPending(io.home);
  if (pending?.state !== "waiting" || pending.device_code !== deviceCode) return { done: await endedElsewhere(io, pending) };
  const again = runAgain(io.guided, loginCommand(pending.broker_url));
  let answer: any;
  try {
    answer = await ask(broker, deviceCode);
  } catch (e) {
    if (isTransient(e)) return { failure: describe(e) };
    if (!(e instanceof BrokerError)) throw e;
    return { done: await end(io, pending, describe(e, again)) };
  }
  if (answer.status === "approved") return { done: await collect(io, pending, answer) };
  if (answer.status === "pending") return { interval: Math.min(Math.max(Number(answer.interval) || 5, 1), 60) };
  if (answer.status === "denied") return { done: await end(io, pending, "The request was denied.") };
  return {
    done: await end(io, pending,
      "The request is no longer valid (expired, already used, or the broker restarted). " +
      "If you did approve it, an unused token may be listed in the Cockpit under My broker tokens.",
      io.guided ? `For a new link ${again}.` : `For a new link ${again}`),
  };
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
    if (!collected) {
      complain(io, refused(e) ? "The broker refused this token. Nothing was saved." : describe(e));
    } else if (refused(e)) {
      const now = readPending(io.home);
      if (now?.state === "collected" && now.token === token) deletePending(io.home);
      complain(io, "The approved token no longer works: the broker refused it. The previous configuration is unchanged.",
        io.guided ? "Run the same command again to log in." : `Log in again with: ${loginCommand(base)}`);
    } else {
      complain(io, `The new token did not work: ${describe(e)}`, "The previous configuration is unchanged.");
      // A broker that no longer answers for itself may never do: there has to be a way on.
      if (e instanceof BrokerError && e.status === 401) {
        complain(io, io.guided
          ? 'To give up on this token, run the same command again and answer "n".'
          : `To give up on this token run: ${SETUP} login --reject`);
      }
    }
    return FAILED;
  }
  if (collected) {
    // What was asked about is this token: a file that holds something else now is another command's.
    const now = readPending(io.home);
    if (now?.state !== "collected" || now.token !== token) return endedElsewhere(io, now);
  }
  if (me.remote_owner) return refuseCockpitToken(io, collected);
  const old = readSaved(io.home);
  const pending = readPending(io.home);
  // An approved token the user's own one makes useless. The saved one is never among them.
  const unused = pending?.state === "collected" && pending.token !== token && pending.token !== old.token ? pending : null;
  saveConfig({ broker_url: base, account_token: token }, { home: io.home });
  // At once: the same token must not be both saved and pending, where a later command would revoke it.
  if (!unused) deletePending(io.home);
  const elsewhere = !collected && pending && !sameBroker(pending.broker_url, base) ? clean(pending.broker_url) : null;
  if (elsewhere && pending?.state === "waiting") say(io, droppedRequest(elsewhere));
  if (old.token && old.token !== token) {
    const left = await retire(io, old, broker, token, me);
    if (left !== "gone") say(io, left === "maker" ? OLD_TOKEN_STAYS : OLD_TOKEN_WORKS);
  }
  if (unused) {
    const revoked = await revokeCollected(io, unused);
    if (revoked !== "revoked") complain(io, unrevoked(unused.broker_url));
    else if (elsewhere) say(io, revokedToken(elsewhere));
    if (revoked !== "foreign") drop(io, unused);
  }
  say(io, `Connected to ${base} as ${quoted(me.name, 64)}.`);
  if (io.env.SW_URL || io.env.SW_ACCOUNT_TOKEN) say(io, "Note: SW_URL / SW_ACCOUNT_TOKEN in the environment override the saved file.");
  return DONE;
}

/**
 * A `remote_owner` token answers permission prompts: an agent must not hold one. One this setup collected is revoked;
 * after one the user gave, the pending request stays as it is.
 */
async function refuseCockpitToken(io: Io, collected: boolean): Promise<Outcome> {
  complain(io, "This is a Cockpit token (remote_owner). It must not be stored on an agent's machine. Create an ordinary token instead.");
  const pending = readPending(io.home);
  if (collected && pending?.state === "collected") {
    const revoked = await revokeCollected(io, pending);
    if (revoked === "revoked") complain(io, "The token was revoked.");
    else complain(io, unrevoked(pending.broker_url));
    if (revoked !== "foreign") drop(io, pending);
  }
  return FAILED;
}

/**
 * What became of the old token. It is revoked only for the same broker and the same account, and never when the new one
 * was made with it ("maker"): a broker ends what a revoked token made.
 */
async function retire(
  io: Io, old: { brokerUrl: string; token: string }, broker: Broker, token: string, me: Me,
): Promise<"gone" | "works" | "maker"> {
  if (!sameBroker(old.brokerUrl, broker.base)) return "works";
  let previous: Me;
  try {
    previous = await new Broker(io, old.brokerUrl).me(old.token);
  } catch (e) {
    return refused(e) ? "gone" : "works";
  }
  if (previous.account_id !== me.account_id || !previous.token_id) return "works";
  if (me.made_by.includes(previous.token_id)) return "maker";
  try {
    await broker.revoke(token, previous.token_id);
    return "gone";
  } catch {
    return "works";
  }
}

/** The answer was about `asked`: it is not used for a request that took its place since. */
function changedSince(io: Io, pending: Pending | null, asked: Collected | undefined): boolean {
  if (!asked || (pending?.state === "collected" && pending.token === asked.token)) return false;
  complain(io, "Another setup command changed the login request. Run this command again.");
  return true;
}

export async function confirm(io: Io, replace = false, asked?: Collected): Promise<Outcome> {
  if (!canSave(io, NOT_CHANGED)) return FAILED;
  return withLock(io, async () => {
    const { pending, inUse } = currentPending(io.home);
    if (inUse) return alreadyInUse(io, inUse);
    if (changedSince(io, pending, asked)) return FAILED;
    if (pending?.state === "collected") {
      const elsewhere = otherSaved(io, pending.broker_url);
      if (elsewhere && !replace) return refuseReplace(io, elsewhere, pending.broker_url);
      return save(io, pending.broker_url, pending.token, true);
    }
    complain(io, pending
      ? `Nothing to confirm yet: the request is not approved. Run: ${SETUP} login --wait`
      : `There is nothing to confirm. Run: ${loginCommand(brokerUrl(io, undefined, null))}`);
    return FAILED;
  });
}

export async function reject(io: Io, asked?: Collected): Promise<Outcome> {
  if (!canSave(io, NOT_CHANGED)) return FAILED;
  return withLock(io, async () => {
    const { pending, inUse } = currentPending(io.home);
    if (inUse) {
      complain(io, "This token is already this machine's token, so it was not revoked. " +
        "To disconnect this machine, revoke it in the Cockpit under My broker tokens.");
      return FAILED;
    }
    if (changedSince(io, pending, asked)) return FAILED;
    if (pending?.state !== "collected") {
      complain(io, "There is nothing to reject: no approved token is waiting.");
      return FAILED;
    }
    const revoked = await revokeCollected(io, pending);
    if (revoked === "failed") {
      complain(io, "The token could not be revoked and was not saved as this machine's token. Run the same command again, " +
        "or revoke it in the Cockpit under My broker tokens.");
      return FAILED;
    }
    drop(io, pending);
    say(io, revoked === "revoked" ? "Rejected: the token was revoked and nothing was saved." : unrevoked(pending.broker_url));
    if (io.guided) say(io, `${revoked === "revoked" ? "" : "Nothing was saved. "}To try again, run the same command again.`);
    return DONE;
  });
}

/**
 * `read` gives what the user typed or piped for the broker it is told, or null when it was too long. It is not called if
 * nothing can be saved. A token the user holds never takes its destination from the pending request.
 */
export async function tokenLogin(io: Io, opts: Options, read: (broker: string) => Promise<string | null>): Promise<Outcome> {
  const named = namedBroker(io, opts.broker);
  if (named !== undefined) brokerAddress(named);
  if (!canSave(io, NOT_REQUESTED)) return FAILED;
  const destination = named ?? (readSaved(io.home).brokerUrl || DEFAULT_BROKER);
  const pending = readPending(io.home);
  if (named === undefined && pending && !sameBroker(pending.broker_url, destination)) {
    complain(io, "A login is in progress for another broker than the one this token would go to. " +
      "Nothing was read or sent. Say which broker the token is for:",
      ...[destination, pending.broker_url].map((url) => `  ${tokenCommand(io, brokerAddress(url))}`));
    return { code: 2 };
  }
  const base = new Broker(io, destination).base;
  const elsewhere = otherSaved(io, base);
  if (elsewhere && !opts.replace) return refuseReplace(io, elsewhere, base);

  // At a terminal the prompt names it.
  if (named === undefined && !io.isTTY) say(io, `The token will be sent to the broker "${base}".`);
  const token = (await read(base))?.trim() ?? "";
  if (!TOKEN_RE.test(token)) {
    complain(io, "That does not look like a SessionWeave token. Nothing was saved.");
    return FAILED;
  }
  return withLock(io, () => save(io, base, token, false));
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
