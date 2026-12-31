/** Set to true only after a run shows that `allowedChannelPlugins` lets the plugin load without the development flag. */
export const CHANNELS_VERIFIED: boolean = false;

export const DEFAULT_BROKER = "https://broker.sessionweave.com";
/** From the home directory: a project's `.npmrc` can point the scope of the package at another registry. */
export const SETUP = "cd ~ && npx -y @sessionweave/setup";

export const USAGE = `Usage: ${SETUP} <command>

  login [--broker URL] [--name NAME] [--replace]   ask the broker to connect this machine
  login --wait [--timeout SECONDS]                 wait for the approval (default 90, 5 to 600)
  login --confirm [--replace]                      save the approved token
  login --reject                                   revoke the approved token
  login --token-stdin [--broker URL] [--replace]   save a token you already have, read from stdin
  plugin <claude|opencode|pi> [--yes]              install the agent's plugin
  status                                           show what is set up
  --help                                           show this text

Without a command, in a terminal, it goes through every step with questions.
Exit codes: 0 done, 1 failed, 2 wrong usage, 3 an answer is needed, 4 still waiting for the approval.`;

export type Runtime = "claude" | "opencode" | "pi";

/** What the user still has to do once the plugin is installed. */
export function stillMissing(runtime: Runtime | "other", channelsVerified = CHANNELS_VERIFIED): string[] {
  switch (runtime) {
    case "claude":
      return [
        "Restart with this command (needed at every start):",
        "  claude --resume <session id> --dangerously-load-development-channels plugin:sessionweave@sessionweave",
        'Then type "/sessionweave:remote" in the session',
        "On Team and Enterprise an admin must also enable channels (channelsEnabled: true). This setup cannot see that policy.",
        ...(channelsVerified
          ? ['If your organisation lists this plugin in allowedChannelPlugins, use "--channels plugin:sessionweave@sessionweave" instead of the development flag']
          : []),
      ];
    case "opencode":
      return ['Restart opencode, then run "/remote-session-control" in it'];
    case "pi":
      return ['In pi, run "/reload" and then "/remote-session-control" to start. While remote control is on, every tool that is not read-only asks for approval.'];
    default:
      return ["This agent has no SessionWeave plugin: it can be reached only while it is working."];
  }
}

/** Printed before the link: the user compares this address with the one the page shows. */
export const brokerLine = (address: string): string =>
  `Broker: ${address}. Show the user both lines. The page must show exactly this broker address; if not, deny.`;

/** The link holds "&": it is never part of a command. */
export const linkLines = (url: string, address: string, minutes: number): string[] => [
  brokerLine(address),
  "Open this link to connect this machine:",
  `  ${url}`,
  `It works on any device for ${minutes} ${minutes === 1 ? "minute" : "minutes"}. After approving, run: ${SETUP} login --wait`,
  "Not connected yet: show this link to the user.",
];

/** `tokenCommand`: how the user stores a token they already have, without it passing through the chat. */
export const codeLines = (code: string, tokenCommand: string): string[] => [
  `Send the code ${code} to the broker's administrator.`,
  "If you already have a token, do not paste it in the chat. Run this yourself in a terminal, where the prompt is hidden:",
  `  ${tokenCommand}`,
  `The request stays open for 24 hours. Then run: ${SETUP} login --wait`,
];

/** `elsewhere`: the saved broker when it is another one, which confirming replaces. */
export const confirmLines = (account: string, broker: string, replaces: boolean, elsewhere: string | null): string[] => [
  `Approved for the account "${account}" on the broker "${broker}".`,
  `Ask the user whether this account is theirs. If yes, run: ${SETUP} login --confirm${elsewhere === null ? "" : " --replace"}`,
  `If not, run: ${SETUP} login --reject`,
  ...(elsewhere === null ? [] : [`This machine is connected to ${elsewhere}. Confirming replaces that connection.`]),
  ...(replaces ? ["Confirming replaces this machine's current token and ends the remote sessions it registered."] : []),
];

export const tokenPrompt = (broker: string): string => `Paste the token for "${broker}" (it stays hidden): `;

export const droppedRequest = (broker: string): string => `The request waiting for "${broker}" was dropped.`;
export const revokedToken = (broker: string): string => `The token approved on "${broker}" was never confirmed: it was revoked.`;

export const OLD_TOKEN_WORKS = "The old token still works. Revoke it in the Cockpit under My broker tokens.";

/** The broker's rule for an account name, in words. */
export const NAME_RULE = "A name has 1-64 letters, digits, spaces or . _ @ - and starts with a letter or digit.";

/** One line for an error the broker answered with; `again` starts a new login. Nothing the broker wrote is repeated. */
export function brokerErrorText(code: string, status: number, again: string): string {
  const texts: Record<string, string> = {
    account_token_limit: `The account already has the maximum number of tokens. Revoke one in the Cockpit under My broker tokens, then run: ${again}`,
    account_not_active: "The account is not active: the broker's administrator has to activate it.",
    account_not_found: "The account does not exist on this broker any more.",
    accounts_unavailable: "The broker cannot use accounts right now. Try again later.",
    device_login_failed: "The broker could not create the token. Try again later.",
    device_login_limit: "Too many open login requests from this address. Try again later.",
    invalid_request: "The broker did not accept the request: it and this command may be of different versions.",
    rate_limited: "Too many requests to the broker. Wait a few minutes and try again.",
  };
  if (Object.hasOwn(texts, code)) return texts[code]!;
  // An unknown code is printed only when it looks like one.
  return `The broker refused the request (${/^[a-z0-9_]{1,64}$/.test(code) ? code : `HTTP ${status}`}).`;
}
