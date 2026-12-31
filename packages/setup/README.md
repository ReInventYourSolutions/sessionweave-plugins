# @sessionweave/setup

Connects this machine to a [SessionWeave](https://github.com/ReInventYourSolutions/sessionweave-broker) broker and installs the plugin of your coding agent (Claude Code, opencode or pi). Needs Node 22 or later.

In a terminal, this goes through every step with questions; add `--broker URL` for a broker of your own:

```
cd ~ && npx -y @sessionweave/setup
```

## Commands

The commands the tool prints start with `cd ~ && `: run inside a project, `npx` would follow that project's npm settings.

Each step ends quickly, so an agent can run them one at a time and ask you in between.

| Command | What it does |
|---|---|
| `login [--broker URL] [--name NAME] [--replace]` | Asks the broker to connect this machine. Prints a link to approve in the browser, or a code for the broker's administrator. |
| `login --wait [--timeout SECONDS]` | Waits for the approval (default 90, 5 to 600) and shows which account approved. |
| `login --confirm [--replace]` / `login --reject` | Saves the approved token, or revokes it. Nothing is saved before `--confirm`; `--replace` is needed when the machine is connected to another broker. |
| `login --token-stdin [--broker URL] [--replace]` | Saves a token you already have, read from standard input. A Cockpit token is refused. |
| `plugin <claude\|opencode\|pi> [--yes]` | Shows the install commands; with `--yes` runs them. |
| `status` | Broker, account, token check, pending login and plugins. |

Without `--broker`, the broker is `SW_URL`, else the one of the login in progress, else the saved one, else `https://broker.sessionweave.com`. A token you give with `--token-stdin` never takes its destination from the login in progress: it goes to `--broker`, else `SW_URL`, else the saved broker, else the public one; if a login is in progress for another broker and none is named, nothing is read and the command asks you to name one. An approved token that is not confirmed is revoked by the next `login` after 15 minutes, or by a `login` for another broker. A `remote_owner` (Cockpit) token is never saved. A token that replaces the saved one of the same account revokes it, unless the new one was made with it: then the old one stays, because revoking it would end both.

## What the link holds

The broker sends `<page>#code=XXXX-XXXX&broker=<id>`. Only that exact form is accepted: a page address over http or https, without a user name or a query, in characters that a shell leaves alone. Anything else is an answer that is not understood. The command adds `&via=<broker address>`, the address it connects through, and prints "Broker: <address>. Show the user both lines. The page must show exactly this broker address; if not, deny." before the link. An agent shows the user both; approve only if the page shows exactly that address. The link holds `&`, so no command ever contains it.

Text from a broker is not passed on as if the command said it: an error it does not know is shown as its code only, a message without a code is quoted after "The broker says:", and account names are quoted.

Exit codes: 0 done, 1 failed, 2 wrong usage, 3 an answer from you is needed, 4 still waiting for the approval.

## Limits

A Cockpit reached by an IPv6 literal (`https://[::1]/connect`) is not accepted in a login link, because `[` and `]` mean something to a shell: give it a host name.

## What it writes

`~/.sessionweave/remote/config.json` holds the broker address and the token; while a login is in progress `pending-login.json` is next to it. Commands that change them take turns through `setup.lock`; one left behind by a stopped command is taken over. Both are readable by you only. The command never prints a token. The saved token is used only for the broker saved with it; `SW_URL` / `SW_ACCOUNT_TOKEN` in the environment override the file.

License: Apache-2.0.
