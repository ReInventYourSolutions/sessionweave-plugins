// Installing the plugin of a coding agent, with the agent's own command line.
import { complain, findProgram, run, say, type Io } from "./io.ts";
import { stillMissing, updateLines, type Runtime } from "./texts.ts";

const REPOSITORY = "ReInventYourSolutions/sessionweave-plugins";
const INSTALL_TIMEOUT_MS = 300_000;
const QUERY_TIMEOUT_MS = 30_000;

export const RUNTIMES: Record<Runtime, { list: string[]; installed: string; commands: string[][] }> = {
  claude: {
    list: ["plugin", "list", "--json"],
    installed: '"sessionweave@sessionweave"',
    commands: [["plugin", "marketplace", "add", REPOSITORY], ["plugin", "install", "sessionweave@sessionweave"]],
  },
  opencode: { list: ["plugin", "list"], installed: "@sessionweave/opencode", commands: [["plugin", "add", "@sessionweave/opencode"]] },
  pi: { list: ["list"], installed: "sessionweave-plugins", commands: [["install", `git:github.com/${REPOSITORY}`]] },
};

export const isRuntime = (name: string): name is Runtime => Object.hasOwn(RUNTIMES, name);

export function installCommands(runtime: Runtime): string[] {
  return RUNTIMES[runtime].commands.map((args) => `  ${runtime} ${args.join(" ")}`);
}

export async function isInstalled(io: Io, runtime: Runtime, file: string): Promise<boolean> {
  const listed = await run(io, file, RUNTIMES[runtime].list, { timeout: QUERY_TIMEOUT_MS });
  return listed.output.includes(RUNTIMES[runtime].installed);
}

export async function plugin(io: Io, runtime: Runtime, yes: boolean): Promise<number> {
  if (io.platform === "win32") {
    complain(io, "Run this in WSL.");
    return 1;
  }
  // Before asking the user to agree to something that cannot run.
  const file = findProgram(io, runtime);
  if (!file) {
    complain(io, `${runtime} is not on this machine's PATH.`);
    return 1;
  }
  if (!yes) {
    say(io, "This will run:", ...installCommands(runtime), "Run it with --yes after the user agrees.");
    return 3;
  }
  if (runtime === "opencode") {
    const { output } = await run(io, file, ["--version"], { timeout: QUERY_TIMEOUT_MS });
    const version = /\d+\.\d+\.\d+[0-9A-Za-z.+-]*/.exec(output)?.[0];
    if (!version || Number.parseInt(version, 10) < 2) {
      complain(io, `opencode 2.x is required; this is ${version ?? "an unknown version"}.`);
      return 1;
    }
  }
  if (await isInstalled(io, runtime, file)) {
    say(io, "Already installed.", ...updateLines(runtime), ...stillMissing(runtime));
    return 0;
  }
  for (const args of RUNTIMES[runtime].commands) {
    const { code } = await run(io, file, args, { timeout: INSTALL_TIMEOUT_MS, show: true });
    if (code !== 0) {
      complain(io, `"${runtime} ${args.join(" ")}" failed (${code === null ? "it did not finish" : `exit ${code}`}).`);
      return 1;
    }
  }
  say(io, ...stillMissing(runtime));
  return 0;
}
