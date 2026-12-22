# @sessionweave/pi

pi extension: follow a pi conversation from the SessionWeave Cockpit, write into it from there, and exchange `@rs-…` messages with other sessions. Needs pi with Node >= 22.19.

## Install

Once per machine: Cockpit → *Remote sessions → Connect an agent* → pick pi → paste the line it gives you in a terminal on this machine.

```bash
pi install git:github.com/ReInventYourSolutions/sessionweave-plugins     # from the public repo
pi install /path/to/sessionweave-plugins                                  # or a local checkout (after `npm ci`)
pi -e /path/to/sessionweave-plugins/packages/pi/src/extension.ts          # one-off try, nothing installed
```

`/reload` picks the extension up in a running pi.

## Use

1. In pi run `/remote-session-control` (or `/remote-session-control my-name`). The answer shows the ID `@rs-…`. Open the Cockpit → Remote sessions.
2. `/remote-session-control off` ends it. `--no-permissions` turns the approval gate off.
3. Messages from the Cockpit arrive as normal user messages (queued while pi is busy).
4. To message another session type `@rs-<id> your text` at the start of a prompt. It does not go to the model; pi shows `[SessionWeave · sent to @rs-<id>]`.
5. Resume with `pi --session <id>` (or `pi -c`): the same ID comes back on its own.

## Limits

- **pi has no approval prompts of its own**, so while remote control is on with permissions, EVERY tool call asks first (in the terminal and in the Cockpit) except `read`, `grep`, `find`, `ls` and `remote_send`. That includes MCP tools and other extensions' tools. Use `--no-permissions` to turn the gate off. Without a UI (print mode) only the Cockpit can answer, and no answer within 10 minutes means deny.
- The first answer wins; if both answer, the one that arrived first applies and you get a note.
- The token in `~/.sessionweave/remote/config.json` is an agent token: it controls only the sessions this extension registered. After replacing it, restart pi (or resume) so it registers again.

More (the exact approval text, resume, development): [docs/internals.md](docs/internals.md).
