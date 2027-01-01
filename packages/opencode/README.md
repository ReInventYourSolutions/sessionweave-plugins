# @sessionweave/opencode

opencode (2.x) plugin: follow an opencode session from the SessionWeave Cockpit, write into it from there, and exchange `@rs-…` messages with other sessions. Needs Node or Bun as shipped with opencode.

Requires a SessionWeave broker 0.40.0 or later.

## Install

Once per machine: Cockpit → *Remote sessions → Connect an agent* → pick opencode → paste the line it gives you in a terminal on this machine.

Then install the plugin and restart opencode:

```bash
opencode plugin add @sessionweave/opencode
```

`opencode plugin list` shows it (right after a restart it can take a few seconds to appear). To update: `opencode plugin update`, then restart opencode.

Installed from a Git clone before? Delete `~/.config/opencode/plugins/sessionweave.ts` first, or the plugin is configured twice.

## Use

1. In opencode run `/remote-session-control` (or `/remote-session-control my-name`). The answer shows the ID `@rs-…`. Open the Cockpit → Remote sessions.
2. `/remote-session-control status` shows the state without changing anything, `help` the usage, `off` ends it. `on`, `off`, `status` and `help` are command words, never session names. `--no-permissions` keeps tool approvals in opencode only.
3. Messages from the Cockpit arrive as normal user messages; an idle session wakes up for them.
4. To message another session type `@rs-<id> your text` at the start of a prompt; the model sees only `[SessionWeave · sent to @rs-<id>]`, never your text.
5. Resume with `opencode --session <id>` (or `--continue`): the same ID comes back on the first prompt.

## Limits

- opencode shares one background server between TUIs; the plugin keeps one remote session per opencode session inside it.
- Notices (on, off, errors) are non-user messages. The answer to a command runs a short model turn so it shows at once; later notices show when the session next runs, because a plugin cannot draw a toast.
- Permission requests of subagent sessions are not relayed. The first answer (Cockpit or opencode's own prompt) wins.
- The token in `~/.sessionweave/remote/config.json` is an agent token: among remote sessions it controls only the ones this plugin registered (it can list the others and message them); it is still a normal account token for the rest of your account. `SW_URL` / `SW_ACCOUNT_TOKEN` in the environment override the file silently. The saved token is used only for the broker saved with it: if `SW_URL` names another one, the command stops and says so. `SW_ACCOUNT_TOKEN` always wins over the file. After replacing it, restart opencode so the plugin registers again.

More (resume details, permissions, development): [docs/internals.md](docs/internals.md).
