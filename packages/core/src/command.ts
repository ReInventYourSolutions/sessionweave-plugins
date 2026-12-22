export type Command =
  | { action: "on"; name?: string; permissions: boolean }
  | { action: "off" | "status" | "help" }
  | { action: "error"; message: string };

/** Words that are commands, never session names. */
export const RESERVED_WORDS: readonly string[] = ["on", "start", "off", "stop", "status", "help"];

export const COMMAND_HELP =
  "Usage: [name] [--no-permissions] turns remote control on for this session (name is optional).\n" +
  "off (or stop) ends it; status shows the ID and state without changing anything.\n" +
  "on turns it on without a name; help shows this text.";

/**
 * The one parser for the remote-control command line of every runtime. `on|start`, `off|stop`, `status` and
 * `help` are reserved and never become a session name; an unknown `--flag` is an error, not a name.
 */
export function parseCommand(args: string): Command {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const first = tokens[0]?.toLowerCase();
  if (first === "off" || first === "stop") return { action: "off" };
  if (first === "status") return { action: "status" };
  if (first === "help" || first === "--help" || first === "-h") return { action: "help" };
  let permissions = true;
  let name: string | undefined;
  const rest = first === "on" || first === "start" ? tokens.slice(1) : tokens;
  for (const t of rest) {
    if (t === "--no-permissions") { permissions = false; continue; }
    if (t.startsWith("-")) return { action: "error", message: `Unknown option ${t}. ${COMMAND_HELP}` };
    if (RESERVED_WORDS.includes(t.toLowerCase())) return { action: "error", message: `"${t}" is a command word, not a session name. ${COMMAND_HELP}` };
    if (name !== undefined) return { action: "error", message: `Unexpected text "${t}": a session name is one word. ${COMMAND_HELP}` };
    name = t;
  }
  return { action: "on", ...(name !== undefined ? { name } : {}), permissions };
}
