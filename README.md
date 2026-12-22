# SessionWeave remote session control: plugins

Plugins that connect a running agent conversation (Claude Code, opencode or pi) to a [SessionWeave](https://github.com/ReInventYourSolutions/sessionweave-broker) broker. Once connected you can **follow the conversation and write into it from the Cockpit**, and agents can exchange `@rs-…` messages with each other.

## Quick start

1. **Install the plugin** for your runtime (commands in the table below). Needs Node 22 or later.
2. **In the Cockpit** open *Remote sessions → Connect an agent*, pick the runtime and paste the line it gives you in a terminal **on the machine where the agent runs**. The line contains a secret token and saves it in `~/.sessionweave/remote/config.json` (readable by you only). You do this once per machine.
3. **Start or resume the agent.** Claude Code needs a flag at every launch (see the table).
4. **Run the command in the agent.** The answer shows the session's ID (`@rs-…`). Open *Cockpit → Remote sessions* and the session is there.

If you run the command before step 2 it tells you exactly that; paste the line and run the command again, no restart needed.

## What works where

| | Claude Code | opencode | pi |
|---|---|---|---|
| Install | `/plugin marketplace add ReInventYourSolutions/sessionweave-plugins`, then `/plugin install sessionweave@sessionweave` | `opencode plugin add @sessionweave/opencode` (once the npm packages are published), or a local path | `pi install git:github.com/ReInventYourSolutions/sessionweave-plugins` |
| Start | `claude --dangerously-load-development-channels plugin:sessionweave@sessionweave` | `opencode` | `pi` |
| Command | `/sessionweave:remote [name]` | `/remote-session-control [name]` | `/remote-session-control [name]` |
| Follow in the Cockpit | yes | yes | yes |
| Write from the Cockpit | **only if Claude Code accepts the channel** | yes | yes |
| Approve tools from the Cockpit | only if the channel is accepted; terminal answers are inferred | yes | yes, and every non-read tool asks |
| Send to another session | type `@rs-<id> text` | same | same |

Honest limits:

- **Claude Code**: channels are a research preview. The development flag is needed at every launch and asks for a confirmation (interactive sessions only). On Team and Enterprise an organisation admin must set `channelsEnabled: true`; if Claude Code prints "blocked by org policy" at startup, Cockpit messages are silently dropped and only *following* works. The plugin cannot see that policy; it warns in the Cockpit transcript when a message shows no sign of having arrived.
- **opencode**: needs opencode 2.x. The npm packages must be published before `opencode plugin add` works; until then use the local-path form in the [opencode README](packages/opencode/README.md).
- **pi**: has no approval prompts of its own, so while remote control is on with permissions every tool except `read`, `grep`, `find`, `ls` asks first, in the terminal and in the Cockpit.
- A token with `remote_owner` (the Cockpit's) controls every remote session of the account. Any other account token, such as the one the plugin uses, controls only the sessions it registered, and can only list the others and message them as a peer. After a token is replaced, the plugin must register again (restart or resume) before it can act for its old sessions.
- Never put the Cockpit's own token on the agent's machine.

## More

- Per runtime: [Claude Code](packages/claude-code/README.md), [opencode](packages/opencode/README.md), [pi](packages/pi/README.md).
- Internals, the shared client API and the security notes for plugin authors: [docs/internals.md](docs/internals.md).

License: Apache-2.0.
