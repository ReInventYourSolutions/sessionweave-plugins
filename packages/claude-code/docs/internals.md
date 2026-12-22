# SessionWeave plugin for Claude Code: internals and reference

Install, use and limits are in the [README](../README.md). This file has the details.

Follow a running Claude Code session and drive it from the SessionWeave Cockpit, and exchange `@rs-…` messages with other remote sessions of the same account. The plugin is a **channel** MCP server plus hooks, built on `@sessionweave/remote-core`. It ships through the `sessionweave` marketplace in this repository (the repo root is the marketplace).

## Requirements

- Claude Code 2.1.234 or later (permission relay needs it; the channels contract is a research preview and may change).
- Login with claude.ai or a Console API key. Bedrock, Vertex and Foundry do not support channels.
- Team and Enterprise organizations: an Owner must set `channelsEnabled: true`. Pro and Max need nothing.
- Node >= 22 on the machine (the plugin runs as `node`).
- A SessionWeave account token, normally written by the line the Cockpit gives you (Remote sessions → Connect an agent) into `~/.sessionweave/remote/config.json` (`{"broker_url": "...", "account_token": "..."}`, mode 0600), or `SW_URL` and `SW_ACCOUNT_TOKEN` in the environment of `claude`. The file is read every time you run the command, so no restart is needed after pasting it. The token is never logged.

## Install

```text
/plugin marketplace add ReInventYourSolutions/sessionweave-plugins
/plugin install sessionweave@sessionweave
```

The plugin is self-contained (`dist/channel.cjs` and `dist/hooks.cjs` bundle the core client, `ws` and the MCP SDK), because a marketplace install does not run `npm install`. `dist/` is committed and CI fails if it is out of date. `dist/THIRD_PARTY_NOTICES` carries the full licence text of every bundled third-party package; the build regenerates it from `node_modules`, so it is committed and checked with the bundles. Rebuild with `npm run build --workspace @sessionweave/claude-code`.

## Start Claude Code with the channel

A custom channel is not on Anthropic's allowlist, so Claude Code must be started with the development flag (interactive sessions only; it asks for a confirmation at every launch and is ignored with `-p` or the Agent SDK):

```bash
claude --dangerously-load-development-channels plugin:sessionweave@sessionweave
```

If your organization lists the plugin in `allowedChannelPlugins` (managed settings) use `--channels plugin:sessionweave@sessionweave` instead.

## Use

- `/sessionweave:remote [name]` (short alias of `/sessionweave:remote-session-control [name]`, same arguments and rules; the bare `/remote-session-control` is not a command in Claude Code) turns remote control on for this session (ID `rs-<name>`, or `rs-` plus 4 hex characters), `... off` ends it, `... status` shows it. The command asks Claude to call the plugin's `remote_control` tool (a command file cannot run code), so it costs one short model turn; the command files tell Claude to reply with the tool's text once, verbatim. `on` and `off` are owner decisions: the `UserPromptSubmit` hook sees the line as the user typed it (Claude Code passes the raw `/…` line, not the expanded body) and arms the tool once for 60 s, bound to this session; the name and `--no-permissions` come from the user's command line, never from the model. A model asked by a peer, a file or a web page to call `on`/`off` is refused. `status` is always open. The command file sets `disable-model-invocation: true`. Limit: the hook socket is private to your user, but any process running as you (including the model through Bash, if you allow it) could still forge the arm or the hook messages; the protection is against injected text, not against local code execution.
- The answer names the remote session ID, says whether inbound works, and, when the session was **not** started with the channel flag, prints the exact command:

  ```bash
  claude --resume <session_id> --dangerously-load-development-channels plugin:sessionweave@sessionweave
  ```

  The "on" text deliberately does not claim that messages arrive: Claude Code never tells a channel server whether its events are accepted, so the text says the session was started with the channel flag and that a startup banner "blocked by org policy" means Cockpit messages will not arrive until an org admin sets `channelsEnabled: true`.

- Messages from the Cockpit or a peer reach the model as `<channel source="sessionweave" origin="cockpit|peer" ...>` events with the text `[SessionWeave · from the Cockpit] ...` or `[SessionWeave · message from @rs-… ...]`. When the owner wrote it in another remote session's chat (`@rs-x text`), the header reads `[SessionWeave · from the Cockpit, written in @rs-x's chat (label) — to answer, use the remote_send tool with to="@rs-x".]`; it keeps Cockpit authority. When the owner writes `@rs-x text` in THIS session's Cockpit chat, the broker delivers it to `@rs-x` and tells this plugin: the model gets `[SessionWeave · the owner sent this to @rs-x from this chat — its reply will arrive as a message from @rs-x. This is only a record: no action is needed.]` plus the text (Claude Code has no way to add context without a turn, so an idle Claude may answer that with a short turn). An idle Claude starts a turn; a busy one gets them together on its next turn.
- Type `@rs-<id> your message` at the start of a prompt to send it to another remote session. The prompt hook sends it and blocks the prompt, so the model never sees your text; Claude Code shows `[SessionWeave · Sent to @rs-<id> ✓ …]` prefixed with its own "blocked by hook" label; Claude Code also puts the typed text back into the input box, so the notice tells you to press Esc twice before the next prompt (or the broker error: not found, unreachable, rate limited). A prompt starting with `@rs-` that is not a valid `@rs-<id> <text>` is refused the same way. `me@rs-host.com` is an ordinary prompt.
- The model answers a peer with the `remote_send` tool (`to="@rs-<id>"`).
- Typed prompts, the assistant's final text of each turn and tool summaries are mirrored to the Cockpit. Messages the server pushed are never mirrored again (the broker writes them into the transcript when it delivers them).

## Delivery warning

**Status of this check: untested against a real delivered message.** Channels were blocked by organisation policy in the account used for the live runs, so no real Claude Code has ever received a message from this plugin. The check was tested only against a simulated Claude Code. If Claude Code stores channel messages differently from what it looks for (the message id or text in the transcript file), every delivered message would get a false warning.

After the plugin pushes a Cockpit or peer message it looks for a sign that Claude Code received it: the message id or text in the session's `transcript_path` file, or a `UserPromptSubmit` carrying the text. Claude counts as busy from a typed prompt or a tool hook until `Stop`, and while a permission request waits; the check starts ~20 s after the turn ends. There is no timer that guesses idle: an interrupted turn sends no `Stop`, and then the plugin cannot tell and says nothing. After `/clear` (another session id) the pending checks are dropped without a note. With no sign it posts ONE transcript note per message and `status` reports the count; if the sign shows up later (checked at `status` and at each turn end, or a prompt carrying it) the warning is cleared and one "received after all" note is posted. It is a warning, never a verdict: inbound is not switched off. An unreadable `transcript_path` gives no note.

Our own `remote_control` / `remote_send` tool calls are not mirrored; other MCP tools appear as `tool (server)`.

## Outbound-only fallback

Claude Code gives a channel server no signal that it was registered as a channel (events sent to an unregistered channel are dropped silently). The server therefore reads the launch flags of the `claude` process (`/proc/<pid>/cmdline`, else `ps`). If no `--channels` / `--dangerously-load-development-channels` flag names `plugin:sessionweave@...`, it logs that on stderr and registers with `inbound:false`: the Cockpit follows the conversation, the broker answers a message to it with 409 `remote_session_unreachable`, and permission relay is off. `SW_CLAUDE_CHANNELS=1|0` overrides the detection. Detection cannot see an organization policy (`channelsEnabled`) that blocks the channel, a declined development-flag confirmation, or a missing allowlist entry for `--channels`; in those cases Claude Code drops the events silently. Use the development flag and accept its prompt.

## Resume

State (remote session ID, reclaim token, whether Cockpit permissions were on) is saved per Claude Code session id in `~/.sessionweave/remote/claude/<session_id>.json`. The saved ID is sent as the name together with the reclaim token, so it comes back after a broker restart too (if nobody took it meanwhile). When you restart with `claude --resume <session_id> --dangerously-load-development-channels plugin:sessionweave@sessionweave`, the `SessionStart` hook (source `resume`) and the channel server reclaim the same `rs-` ID automatically. If the ID was released meanwhile (offline for more than 120 s and taken by someone else) the session gets a new ID. The owner's permissions choice is what is saved (also when the session ran outbound-only), a state without the flag resumes with relay off. `/clear` starts a new Claude session id; remote control stays attached to the session it was turned on in (the mirror continues) until you turn it off and on again.

## Permission relay

When channels are active, Claude Code also sends each tool-approval prompt to the server. It is asked in the Cockpit (summary: tool, Claude's description and the arguments, every invisible or control character shown as an escape, at most 1900 characters as head + marker + tail). The terminal dialog stays open and **the first answer wins inside Claude Code**. A Cockpit answer is forwarded as a channel permission verdict. Claude Code gives no event for the answer to a terminal dialog (the hooks docs list none: `PermissionDenied` is auto-mode only, `Notification` only announces the prompt). The server infers it, conservatively:

- **Allowed** only on an exact, unique correlation: a `PostToolUse` or `PostToolUseFailure` (an allowed tool that failed still ran) whose `tool_input`, serialized as JSON, equals the request's `input_preview` (whitespace outside values is ignored; inside values runs and `\n`/`\t` are folded to one space, never deleted). A truncated preview (a value over 3,500 code points shown as head + `⋯ N code points elided ⋯` + tail, or the 200-unit trailing-ellipsis cut of older clients) is never an allow: the elided part cannot be compared and a model could type a marker itself, so such a request becomes unknown. No other pending request may match too. A `PostToolUseFailure` is never an allow (a denied tool can surface as a failure): it marks the request unknown. The broker is told `source: terminal`, so a later Cockpit answer gets 409 `permission_answered` and is not applied.
- **Denied** at `Stop` or at the next user-typed prompt, after a 3 s grace (the hooks are async and may arrive out of order), only for requests that were already open then and whose tool name did not run.
- **Unknown** otherwise (a same-named tool ran but no exact match: truncated, redacted or unserializable preview, a different format than expected, two identical requests): nothing is posted and the request stays pending at the broker, so a late Cockpit answer can still be recorded although Claude Code dropped it. Pushed channel text never settles anything.

Residual inaccuracy:

- If the preview format differs from the JSON serialization the match fails and requests become "unknown" (safe, but the Cockpit may keep showing them as pending).
- Long inputs (any value over 3,500 code points) answered at the terminal stay pending in the Cockpit: their preview is truncated, so an allow is never inferred (only the deny when no same-named tool ran).
- Newline vs space, and a no-break space (NBSP) vs a space, are indistinguishable in Claude's preview: a multi-line command denied at the terminal followed by an auto-allowed one-line twin would be recorded as allow.
- A tool denied at the terminal while an identical call ran is not distinguishable.
- A `PostToolUse` that arrives more than 3 s after `Stop` (a heavily loaded machine) can still yield a false deny.
- A Cockpit answer arriving after the terminal already answered (up to the 3 s grace after `Stop`) is recorded by the broker although Claude Code drops it.

If the Cockpit answers first its verdict goes to Claude Code and the terminal dialog closes. Use `/sessionweave:remote-session-control --no-permissions` to keep prompts terminal-only.

## How it works

- `.claude-plugin/plugin.json` declares the stdio MCP server `sessionweave` (`node ${CLAUDE_PLUGIN_ROOT}/dist/channel.cjs`) with the `claude/channel` and `claude/channel/permission` capabilities and the tools `remote_send` and `remote_control`, and `hooks/hooks.json` the hooks (exec form, `node dist/hooks.cjs`).
- The `SessionStart` hook writes `{session_id, transcript_path, cwd, source}` to `~/.sessionweave/remote/claude/current-<claude pid>.json` (0600, directory 0700). The channel server is spawned by the same `claude` process, so it finds the file by its parent pid (if a shell wrapper sits in between, both walk up past `sh`/`bash`/`zsh`). Stale files of dead processes are removed.
- Hooks talk to the channel server over a private unix socket `~/.sessionweave/remote/claude/sock-<claude pid>` (0600): `UserPromptSubmit` (synchronous, so it can block `@rs-` prompts; every other prompt passes untouched), and `PostToolUse` and `Stop` (async). If the server is not reachable the hooks do nothing and never block an ordinary prompt; a typed `@rs-` prompt is the exception: it is blocked with "not sent?" (whether it was sent is unknown) instead of reaching the model. The channel server creates the socket directory itself (0700) and keeps retrying, so a first run before the SessionStart hook has created it works. When remote control stops by itself (the broker released the ID) you are told at your next prompt (a system message) and by `status`.
- The MCP SDK is pinned to 1.32.3, whose newest protocol revision is 2025-11-25; revision 2026-07-28 (which the recon says a channel server must not negotiate) is not supported by it, and a test asserts that.
- Security: peer and Cockpit text is wrapped by the core wrappers (never hand-built), the channel `meta` keys are `origin`, `message_id`, `from_rsid` only (a `remote.sent` record carries `message_id` only). An unknown `origin` is wrapped as a peer message from `@unknown`, never as the owner. `remote_control` on/off need the arm described above, so injected text cannot turn remote control on, off or rename it. The `meta` values are validated: `origin` only `cockpit`/`peer`, `from_rsid` only a well-formed `rs-` ID.

## Development

```bash
npm ci && npm run lint && npm test            # from the repo root
npm run build --workspace @sessionweave/claude-code
SW_URL=... SW_ACCOUNT_TOKEN=... node packages/claude-code/scripts/live-smoke.mjs   # plays Claude Code against a real broker
claude plugin validate packages/claude-code && claude plugin validate .
```
