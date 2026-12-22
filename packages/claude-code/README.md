# SessionWeave plugin for Claude Code

Follow a Claude Code session from the SessionWeave Cockpit, write into it from there, and exchange `@rs-…` messages with other sessions. Needs Claude Code 2.1.234+, Node 22+ and a claude.ai or Console API login (Bedrock, Vertex and Foundry have no channels).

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
2. Run `/sessionweave:remote` (or `/sessionweave:remote my-name`). The answer shows the ID. Open the Cockpit → Remote sessions.
3. `/sessionweave:remote status` shows the state, `/sessionweave:remote off` ends it. `--no-permissions` keeps tool approvals in the terminal only. The long form `/sessionweave:remote-session-control` is the same command.
4. To message another session type `@rs-<id> your text` at the start of a prompt. The text is not sent to Claude. Claude Code shows "blocked by hook" and the plugin's `Sent to @rs-… ✓`; the text stays in the input box, so press **Esc twice** to clear it before your next prompt.
5. When a peer writes to you, Claude answers with the `remote_send` tool. Peers are not the owner: Claude is told to ask you before anything destructive.

## Limits

- **The Cockpit can write into this session only if Claude Code accepts the channel.** If its startup banner says `--dangerously-load-development-channels blocked by org policy`, messages are dropped silently and only following works. Team and Enterprise: an org admin sets `channelsEnabled: true`. After each Cockpit message the plugin looks for a sign that Claude Code received it; with none (20 s after the turn ends) it posts one warning note in the Cockpit transcript and in `status`. It is a warning, not a verdict: nothing is switched off.
- Without the flag the session is outbound only (the Cockpit follows it; the command prints the exact command to restart with).
- Approvals asked in the terminal are inferred (Claude Code gives no event for them): a few cases stay "pending" in the Cockpit. Details: [internals](docs/internals.md#permission-relay).
- `on` and `off` only work from the command you type yourself; text from a peer, a file or a web page cannot start or stop remote control.
- The token in `~/.sessionweave/remote/config.json` is an agent token: it controls only the sessions this plugin registered and cannot approve tools. If you replace the token, restart or resume the session so the plugin registers again.

More (how it works, resume, permission relay rules, development): [docs/internals.md](docs/internals.md).
