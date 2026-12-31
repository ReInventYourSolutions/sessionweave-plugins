// What is set up on this machine.
import { ConfigError, loadConfig, type Config } from "@sessionweave/remote-core";
import { Broker, pageAddress } from "./api.ts";
import { clean, findProgram, quoted, say, type Io } from "./io.ts";
import { brokerUrl, describe, loginCommand, refused } from "./login.ts";
import { readPending, readSaved } from "./pending.ts";
import { isInstalled, RUNTIMES } from "./plugin.ts";
import { brokerLine, SETUP, stillMissing, type Runtime } from "./texts.ts";

export async function status(io: Io): Promise<number> {
  const works = await connection(io);

  let pending = readPending(io.home);
  if (pending?.state === "collected" && pending.token === readSaved(io.home).token) pending = null;
  if (!pending) say(io, "Pending login: none");
  else if (pending.state === "collected") say(io, `Pending login: approved for ${quoted(pending.account_name, 64)}, not confirmed`);
  else if (!pending.verification_url) say(io, `Pending login: waiting for approval, code ${clean(pending.user_code)}`);
  else {
    say(io, "Pending login: waiting for approval", `  ${brokerLine(pageAddress(pending.broker_url))}`,
      `  ${clean(pending.verification_url, 4000)}`);
  }

  let found = 0;
  for (const runtime of Object.keys(RUNTIMES) as Runtime[]) {
    const file = findProgram(io, runtime);
    if (!file) continue;
    found++;
    if (await isInstalled(io, runtime, file)) say(io, `${runtime}: plugin installed`, ...stillMissing(runtime).map((line) => `  ${line}`));
    else say(io, `${runtime}: plugin not installed`, `  To install it: ${SETUP} plugin ${runtime}`);
  }
  if (!found) say(io, ...stillMissing("other"));
  return works ? 0 : 1;
}

/** Prints broker, account and token; true when the token works. */
async function connection(io: Io): Promise<boolean> {
  let config: Config;
  try {
    config = loadConfig({ home: io.home, env: io.env });
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    const nothing = !readSaved(io.home).token && !io.env.SW_ACCOUNT_TOKEN;
    say(io, nothing ? `Not connected. Run: ${loginCommand(brokerUrl(io, undefined, readPending(io.home)))}` : `Not connected. ${clean(e.message, 600)}`);
    return false;
  }
  const source = io.env.SW_ACCOUNT_TOKEN ? "from the environment" : "from the saved file";
  try {
    const broker = new Broker(io, config.brokerUrl);
    say(io, `Broker: ${broker.base}`);
    const me = await broker.me(config.accountToken);
    say(io, `Account: ${quoted(me.name, 64)}`, `Token: works (${source})`);
    return true;
  } catch (e) {
    say(io, refused(e) ? `Token: refused by the broker (${source})` : `Token: could not be checked (${source}). ${describe(e)}`);
    return false;
  }
}
