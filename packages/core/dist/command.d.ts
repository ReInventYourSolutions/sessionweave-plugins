export type Command = {
    action: "on";
    name?: string;
    permissions: boolean;
} | {
    action: "off" | "status" | "help";
} | {
    action: "error";
    message: string;
};
/** Words that are commands, never session names. */
export declare const RESERVED_WORDS: readonly string[];
export declare const COMMAND_HELP: string;
/**
 * The one parser for the remote-control command line of every runtime. `on|start`, `off|stop`, `status` and
 * `help` are reserved and never become a session name; an unknown `--flag` is an error, not a name.
 */
export declare function parseCommand(args: string): Command;
