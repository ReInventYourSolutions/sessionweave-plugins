# @sessionweave/opencode

opencode (2.x) plugin: follow an opencode session from the SessionWeave Cockpit, write into it from there, and exchange `@rs-…` messages with other sessions. Needs Node or Bun as shipped with opencode.

## Install

Once per machine: Cockpit → *Remote sessions → Connect an agent* → pick opencode → paste the line it gives you in a terminal on this machine.

Then add the plugin to `~/.config/opencode/opencode.json` (key `plugins`) and restart opencode:

```json
{ "plugins": ["@sessionweave/opencode"] }
```

or, from a local checkout of the plugins repo (after `npm ci`; this is the form that works today):

```json
{ "plugins": ["/path/to/sessionweave-plugins/packages/opencode"] }
```

`opencode plugin add @sessionweave/opencode` and the npm name only work once `@sessionweave/remote-core` and `@sessionweave/opencode` are published on npm (they are not yet). A Git specifier cannot work.

## Use

1. In opencode run `/remote-session-control` (or `/remote-session-control my-name`). The answer shows the ID `@rs-…`. Open the Cockpit → Remote sessions.
2. `/remote-session-control off` ends it. `--no-permissions` keeps tool approvals in opencode only.
3. Messages from the Cockpit arrive as normal user messages; an idle session wakes up for them.
4. To message another session type `@rs-<id> your text` at the start of a prompt; the model sees only `[SessionWeave · sent to @rs-<id>]`, never your text.
5. Resume with `opencode --session <id>` (or `--continue`): the same ID comes back on the first prompt.

## Limits

- The npm packages are not published yet (see Install).
- opencode shares one background server between TUIs; the plugin keeps one remote session per opencode session inside it.
- Notices (on, off, errors) are non-user messages. The answer to a command runs a short model turn so it shows at once; later notices show when the session next runs, because a plugin cannot draw a toast.
- Permission requests of subagent sessions are not relayed. The first answer (Cockpit or opencode's own prompt) wins.
- The token in `~/.sessionweave/remote/config.json` is an agent token: it controls only the sessions this plugin registered. After replacing it, restart opencode so the plugin registers again.

More (resume details, permissions, development): [docs/internals.md](docs/internals.md).
