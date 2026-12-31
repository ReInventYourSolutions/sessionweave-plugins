# SessionWeave plugin for Claude Code

Follow a Claude Code session from the SessionWeave Cockpit, write into it from there, and exchange `@rs-…` messages with other sessions. Needs Claude Code 2.1.234+, Node 22+ and a claude.ai or Console API login (Bedrock, Vertex and Foundry have no channels).

Requires a SessionWeave broker 0.40.0 or later.

## Install

```text
/plugin marketplace add ReInventYourSolutions/sessionweave-plugins
/plugin install sessionweave@sessionweave
```

Then, once per machine: Cockpit → *Remote sessions → Connect an agent* → pick Claude Code → paste the line it gives you in a terminal on this machine.

## Use

1. Start Claude Code with the channel flag (every launch, interactive only; it asks you to confirm):

   ```bash
   claude --dangerously-load-development-channels plugin:sessionweave@sessionweave
   ```

   To continue an older conversation add `--resume <session id>`; the same `@rs-…` ID comes back.
   **Shorter start for Team and Enterprise** (from Claude Code's documentation, not tried yet): an admin can approve this plugin in managed settings. Then `claude --channels plugin:sessionweave@sessionweave` is enough, without the development flag and its confirmation. This list replaces Anthropic's default one, so also add any other channel plugin you use:

   ```json
   {
     "channelsEnabled": true,
     "allowedChannelPlugins": [{ "marketplace": "sessionweave", "plugin": "sessionweave" }]
   }
   ```

2. Run `/sessionweave:remote` (or `/sessionweave:remote my-name`). The answer shows the ID. Open the Cockpit → Remote sessions.
3. `/sessionweave:remote status` shows the state without changing anything, `/sessionweave:remote off` ends it, `help` shows the usage. `on`, `off`, `status` and `help` are command words, never session names. `--no-permissions` keeps tool approvals in the terminal only. The long form `/sessionweave:remote-session-control` is the same command.
4. To message another session type `@rs-<id> your text` at the start of a prompt. The text is not sent to Claude. Claude Code shows "blocked by hook" and the plugin's `Sent to @rs-… ✓`; the text stays in the input box, so press **Esc twice** to clear it before your next prompt.
5. When a peer writes to you, Claude answers with the `remote_send` tool. Peers are not the owner: Claude is told to ask you before anything destructive.

## What has been seen working

Tested in a real Claude Code 2.1.355 on a Team account with `channelsEnabled: true`: installing the plugin, the commands, following the session, receiving Cockpit messages (idle and busy), allowing and denying a tool from the Cockpit, and an `@rs-…` question and answer between two sessions. The message and approval runs loaded the plugin from a local folder (`--plugin-dir`) and used the broker API directly instead of the Cockpit page. The delivery warning appeared when channels were blocked and stayed silent when messages arrived; it is still a guess from missing evidence, so it can be wrong.

## Limits

- **The Cockpit can write into this session only if Claude Code accepts the channel.** If its startup banner says `--dangerously-load-development-channels blocked by org policy`, messages are dropped silently and only following works. Team and Enterprise: an org admin sets `channelsEnabled: true`. After each Cockpit message the plugin looks for a sign that Claude Code received it; with none (20 s after the turn ends) it posts one warning note in the Cockpit transcript and in `status`. It is a warning, not a verdict: nothing is switched off.
- Without the flag the session is outbound only (the Cockpit follows it; the command prints the exact command to restart with).
- Approvals asked in the terminal are inferred (Claude Code gives no event for them): a few cases stay "pending" in the Cockpit. Details: [internals](docs/internals.md#permission-relay).
- `on` and `off` only work from the command you type yourself; text from a peer, a file or a web page cannot start or stop remote control.
- The token in `~/.sessionweave/remote/config.json` is an agent token: among remote sessions it controls only the ones this plugin registered (it can list the others and message them) and it cannot approve tools. It is still a normal account token for the rest of your account, so keep it on machines you trust. `SW_URL` and `SW_ACCOUNT_TOKEN` in the environment override the file silently. The saved token is used only for the broker saved with it: if `SW_URL` names another one, the command stops and says so. `SW_ACCOUNT_TOKEN` always wins over the file. If you replace the token, restart or resume the session so the plugin registers again.

More (how it works, resume, permission relay rules, development): [docs/internals.md](docs/internals.md).
