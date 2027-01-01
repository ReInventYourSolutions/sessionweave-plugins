// Arguments to commands; with none, in a terminal, every step with questions.
import { spawn } from "node:child_process";
import { homedir, hostname } from "node:os";
import { parseArgs } from "node:util";
import { Cancelled, complain, findProgram, Input, readAll, say, type Io } from "./io.ts";
import { confirm, DEFAULT_WAIT_SECONDS, describe, login, reject, tokenLogin, wait, type Options, type Outcome } from "./login.ts";
import { installCommands, isInstalled, isRuntime, plugin, RUNTIMES } from "./plugin.ts";
import { status } from "./status.ts";
import { runAgain, SETUP, stillMissing, tokenPrompt, updateLines, USAGE, type Runtime } from "./texts.ts";

export async function main(argv: string[], io: Io): Promise<number> {
  try {
    return await dispatch(argv, io);
  } catch (e) {
    if (e instanceof Cancelled) complain(io, "Cancelled.");
    else complain(io, describe(e, runAgain(io.guided, `${SETUP} login`)));
    return 1;
  }
}

function usage(io: Io): number {
  complain(io, USAGE);
  return 2;
}

/** Null for an unknown option or a value that is missing. The arguments are not repeated: one may be a secret. */
function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        broker: { type: "string" }, name: { type: "string" }, replace: { type: "boolean" }, wait: { type: "boolean" },
        timeout: { type: "string" }, confirm: { type: "boolean" }, reject: { type: "boolean" },
        "token-stdin": { type: "boolean" }, yes: { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    });
  } catch {
    return null;
  }
}

const LOGIN_FLAGS = ["broker", "name", "replace", "wait", "timeout", "confirm", "reject", "token-stdin"];

async function dispatch(argv: string[], io: Io): Promise<number> {
  if (argv.length === 0) return io.isTTY ? guided(io) : usage(io);
  const parsed = parse(argv);
  if (!parsed) return usage(io);
  const { values, positionals: [command, ...rest] } = parsed;
  if (values.help) {
    say(io, USAGE);
    return 0;
  }
  const given = Object.keys(values);
  const only = (...allowed: string[]) => given.every((flag) => allowed.includes(flag));

  // A person who only names the broker: the guided way.
  if (command === undefined && io.isTTY && given.length === 1 && values.broker !== undefined) return guided(io, values.broker);

  if (command === "status" && rest.length === 0 && only()) return status(io);
  if (command === "plugin" && rest.length === 1 && isRuntime(rest[0]!) && only("yes")) return plugin(io, rest[0], values.yes === true);
  if (command !== "login" || rest.length > 0 || !only(...LOGIN_FLAGS)) return usage(io);

  const step = (["wait", "confirm", "reject", "token-stdin"] as const).filter((flag) => values[flag]);
  if (step.length > 1 || (values.timeout !== undefined && !values.wait)) return usage(io);
  if (values.wait) {
    const seconds = values.timeout === undefined ? DEFAULT_WAIT_SECONDS : /^\d{1,3}$/.test(values.timeout) ? Number(values.timeout) : 0;
    return seconds >= 5 && seconds <= 600 ? (await wait(io, seconds)).code : usage(io);
  }
  if (values.confirm) return (await confirm(io, values.replace)).code;
  if (values.reject) return (await reject(io)).code;
  const options: Options = { broker: values.broker, name: values.name, replace: values.replace };
  if (values["token-stdin"]) {
    const input = new Input(io);
    const read = io.isTTY ? (broker: string) => input.line(tokenPrompt(broker), true) : () => readAll(io, 1024);
    return (await tokenLogin(io, options, read)).code;
  }
  return (await login(io, options)).code;
}

async function guided(io: Io, broker?: string): Promise<number> {
  io.guided = true;
  const input = new Input(io);
  const ask = async (question: string) => {
    io.stdout.write(`${question} [y/N] `);
    return /^y(es)?$/i.test((await input.line("")).trim());
  };
  const connected = await guidedLogin(io, input, ask, { broker });
  if (connected !== 0) return connected;
  if (io.platform === "win32") {
    complain(io, "Run this in WSL.");
    return 1;
  }

  let found = 0;
  for (const runtime of Object.keys(RUNTIMES) as Runtime[]) {
    const file = findProgram(io, runtime);
    if (!file) continue;
    found++;
    if (await isInstalled(io, runtime, file)) {
      say(io, `${runtime}: plugin installed`, ...updateLines(runtime), ...stillMissing(runtime));
      continue;
    }
    say(io, `To install the ${runtime} plugin, this will run:`, ...installCommands(runtime));
    if (await ask("Run these now?")) {
      const code = await plugin(io, runtime, true);
      if (code !== 0) return code;
    }
  }
  if (!found) say(io, ...stillMissing("other"));
  return 0;
}

async function guidedLogin(
  io: Io, input: Input, ask: (question: string) => Promise<boolean>, options: Options,
): Promise<number> {
  let outcome: Outcome = await login(io, options);
  for (;;) {
    // The broker the user is asked about is the one the next step uses.
    options.broker = outcome.broker;
    if (outcome.need === "replace" && !options.replace) {
      if (!(await ask("Replace it?"))) return outcome.code;
      options.replace = true;
    } else if (outcome.need === "name" && !options.name) {
      options.name = (await input.line("Account name: ")).trim();
      if (!options.name) return outcome.code;
    } else if (outcome.need === "token") {
      say(io, "If you already have a token, paste it now; press Enter to stop.");
      let typed = true;
      const saved = await tokenLogin(io, options, async (broker) => {
        const token = await input.line(tokenPrompt(broker), true);
        typed = token.trim() !== "";
        return token;
      });
      return typed ? saved.code : 1;
    } else if (outcome.need === "waiting") {
      outcome = await wait(io, 600);
      if (outcome.code === 4) return 4;
      continue;
    } else if (outcome.need === "confirm") {
      if (!(await ask(`Is the account "${outcome.account}" on "${outcome.broker}" yours?`))) {
        // Not their account: nothing more is set up.
        await reject(io, outcome.request);
        return 1;
      }
      const saved = await confirm(io, options.replace, outcome.request);
      if (saved.need !== "replace" || !(await ask("Replace it?"))) return saved.code;
      return (await confirm(io, true, outcome.request)).code;
    } else {
      return outcome.code;
    }
    outcome = await login(io, options);
  }
}

export function runProcess(): Promise<number> {
  return main(process.argv.slice(2), {
    env: process.env,
    home: homedir(),
    platform: process.platform,
    hostname: hostname(),
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    isTTY: Boolean(process.stdin.isTTY),
    fetch,
    spawn,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}
