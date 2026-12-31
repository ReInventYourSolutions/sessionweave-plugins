# SessionWeave remote session control: plugins

Plugins that connect a running agent conversation (Claude Code, opencode or pi) to a [SessionWeave](https://github.com/ReInventYourSolutions/sessionweave-broker) broker. Once connected you can **follow the conversation and write into it from the Cockpit**, and agents can exchange `@rs-…` messages with each other.

**Needs a SessionWeave broker 0.40.0 or later** (older brokers have no remote sessions) and Node 22 or later on the agent's machine.

## Quick start

Tell your agent, **on the machine where it runs**:

```
Install SessionWeave: read https://broker.sessionweave.com/skill.md and follow "Set up this machine"
```

With your own broker, give its address instead. Or run this in a terminal there (Node 22 or later):

```
cd ~ && npx -y @sessionweave/setup
```

It connects the machine to a broker (you approve it in the browser, or with a token its administrator gives you), saves the token in `~/.sessionweave/remote/config.json` (readable by you only) and, after your yes, installs the plugin of your runtime. You do this once per machine. The single commands, for agents and scripts, are in [packages/setup](packages/setup/README.md).

Then **start or resume the agent** (Claude Code needs a flag at every launch, see the table) and **run the command in the agent**. The answer shows the session's ID (`@rs-…`). Open *Cockpit → Remote sessions* and the session is there.

By hand, without the setup command: install the plugin with the commands in the table below, then in the Cockpit open *Remote sessions → Connect an agent*, pick the runtime and paste the line it gives you in a terminal on the agent's machine (it contains a secret token). If you run the command in the agent before that, it says the machine is not set up; paste the line and run the command again, no restart needed.

## What has been seen working

In a real Claude Code 2.1.355 on a Team account with `channelsEnabled: true`, against a real local broker: installing, the commands, following the session, Cockpit messages (to an idle and to a busy session), allowing and denying a tool from the Cockpit, and an `@rs-…` question and answer between two Claude Code sessions. These message and approval runs loaded the plugin from a local folder, not from the marketplace, and called the broker API the Cockpit uses rather than clicking in the Cockpit page. Against a real broker (the distributed e2e, phase 12): **opencode 2.6.1 with a real model** received Cockpit and peer messages, was woken from idle by a Cockpit message, and had its permission prompts answered from the Cockpit. **pi 1.10.0 with the real extension, driven by a scripted local model** (not a real LLM), received messages, answered a peer with `remote_send`, and had a bash call allowed or denied from the Cockpit; it also covered rename, offline and resume. Both were loaded by local path, not through `opencode plugin add` or `pi install`. The npm install of the opencode plugin was checked with opencode 2.6.1 up to loading the plugin and offering its command.

## What works where

| | Claude Code | opencode | pi |
|---|---|---|---|
| Install | `/plugin marketplace add ReInventYourSolutions/sessionweave-plugins`, then `/plugin install sessionweave@sessionweave` | `opencode plugin add @sessionweave/opencode` | `pi install git:github.com/ReInventYourSolutions/sessionweave-plugins` |
| Start | `claude --dangerously-load-development-channels plugin:sessionweave@sessionweave` | `opencode` | `pi` |
| Command | `/sessionweave:remote [name]` | `/remote-session-control [name]` | `/remote-session-control [name]` |
| Follow in the Cockpit | yes | yes | yes |
| Write from the Cockpit | **only if Claude Code accepts the channel** | yes | yes |
| Approve tools from the Cockpit | only if the channel is accepted; terminal answers are inferred | yes | yes, and every non-read tool asks |
| Send to another session | type `@rs-<id> text` | same | same |

Honest limits:

- **Claude Code**: channels are a research preview. The development flag is needed at every launch and asks for a confirmation (interactive sessions only). On Team and Enterprise an organisation admin must set `channelsEnabled: true`; if Claude Code prints "blocked by org policy" at startup, Cockpit messages are silently dropped and only *following* works. The plugin cannot see that policy; it warns in the Cockpit transcript when a message shows no sign of having arrived.
- **opencode**: needs opencode 2.x.
- **pi**: has no approval prompts of its own, so while remote control is on with permissions every tool except `read`, `grep`, `find`, `ls` asks first, in the terminal and in the Cockpit.
- A token with `remote_owner` (the Cockpit's) controls every remote session of the account. Any other account token controls only the sessions it registered, and can only list the others and message them as a peer. The plugin's token is such a token, but it is still a normal account token for the rest of your account: use it only on machines you trust, and note that `SW_URL` / `SW_ACCOUNT_TOKEN` in the environment override the saved file silently. The saved token is used only for the broker saved with it: if `SW_URL` names another one, the command stops and says so. `SW_ACCOUNT_TOKEN` always wins over the file. After a token is replaced, the plugin must register again (restart or resume) before it can act for its old sessions.
- Never put the Cockpit's own token on the agent's machine.

## More

- Per runtime: [Claude Code](packages/claude-code/README.md), [opencode](packages/opencode/README.md), [pi](packages/pi/README.md).
- Internals, the shared client API and the security notes for plugin authors: [docs/internals.md](docs/internals.md).

License: Apache-2.0.
