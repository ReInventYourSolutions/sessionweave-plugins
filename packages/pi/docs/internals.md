# @sessionweave/pi: internals and reference

Install, use and limits are in the [README](../README.md). This file has the details.

pi extension for SessionWeave remote session control: follow a running pi conversation and drive it from the Cockpit, and exchange `@rs-…` messages with other remote sessions of the same account. Built on `@sessionweave/remote-core`.

## Install

Configure the broker once with the line the Cockpit gives you (Remote sessions → Connect an agent), which writes `~/.sessionweave/remote/config.json` (`{"broker_url": "...", "account_token": "..."}`, mode 0600); `SW_URL` and `SW_ACCOUNT_TOKEN` in the environment also work. The file is read each time you run the command, so no restart is needed after pasting it.

```bash
# from the plugins repo (public)
pi install git:github.com/ReInventYourSolutions/sessionweave-plugins   # the built core is committed: no build step
# from a local checkout of this repo (after `npm ci`)
pi install /path/to/sessionweave-plugins
# one-off try, nothing installed
pi -e /path/to/sessionweave-plugins/packages/pi/src/extension.ts
```

Needs pi with Node >= 22.19. `/reload` picks the extension up in a running pi.

## Use

- `/remote-session-control [name] [--no-permissions]` registers this conversation (ID `rs-<name>`, or `rs-` plus 4 hex characters), connects, and prints the remote session ID. Then open the Cockpit.
- `/remote-session-control off` ends the remote session and forgets its saved state.
- Messages from the Cockpit or from a peer arrive as a normal user message (`[SessionWeave · from the Cockpit] ...`). When the owner wrote it in another remote session's chat (`@rs-x text`), the header reads `[SessionWeave · from the Cockpit, written in @rs-x's chat (label) — to answer, use the remote_send tool with to="@rs-x".]`; it keeps Cockpit authority. While pi is busy they are queued as a follow-up; when idle they start a turn.
- Type `@rs-<id> your message` at the start of a prompt to send it to another remote session. The prompt does not go to the model; `[SessionWeave · sent to @rs-<id>]` is shown, or the broker error (not found, unreachable, rate limited).
- The model can answer a peer with the `remote_send` tool (`to="@rs-<id>"`). Without remote control it answers "Not sent: SessionWeave remote control is not on in this session."
- When the owner writes `@rs-x text` in this conversation's Cockpit chat, the broker delivers it to `@rs-x` and tells this extension; you see `[SessionWeave · the owner sent this to @rs-x from this chat — its reply will arrive as a message from @rs-x.]` plus the text, added for the next turn (no turn is started). It is a record, not a request.
- Typed prompts, assistant text and tool summaries are mirrored to the Cockpit. Messages the extension injected are not mirrored again: the broker already records them.

## Resume

The saved ID is sent as the name together with the reclaim token, so it comes back even after a broker restart (if nobody took it meanwhile). `session_start` never waits for the broker: the resume runs in the background and its outcome is shown as a notification.

The remote session ID and its reclaim token are saved per pi session under `~/.sessionweave/remote/pi/<pi session id>.json`. Resume the conversation with:

```bash
pi --session <session id>      # full or partial id; `pi -c` continues the latest in the folder
```

When saved state exists, the extension reclaims the same remote session ID automatically on `session_start`, with no command needed. If the ID was released meanwhile (offline for more than 120 s and taken by someone else) the session gets a new ID and you are told. If remote control stops for good (the broker expired the session) you are told too; run `/remote-session-control` again.

## Permissions policy

pi has no approval prompts of its own, so the extension gates by default: while remote control is on and the session was registered with permissions (the default; `--no-permissions` turns it off), EVERY tool call asks first, except the read-only built-ins `read`, `grep`, `find`, `ls` and our own `remote_send`. MCP tools, other extensions' tools and new built-ins are therefore gated too.

- The terminal dialog opens at once and shows the full call: the whole command (or path, size and content of a write, or each edit's old/new text), never truncated or folded; newlines show as ⏎, a literal ⏎ as `\u23ce`, a backslash as `\\`, and every control, format, bidi, default-ignorable or unassigned character, non-ASCII space and blank filler as `\xNN` / `\uNNNN` / `\u{...}`, so the rendering is lossless. The request goes to the broker in parallel (a hung broker, 15 s request timeout, never delays the dialog). The broker/Cockpit copy is the same text; when longer than 1900 characters it is the first 1200, `[… N characters omitted — see the terminal …]`, and the last 600, so the end of a command is always visible.
- The first answer wins: if the Cockpit answers first the dialog is closed; if the terminal answers first it is posted to the broker as `source: "terminal"` (afterwards, if the broker was slow). If the broker then answers 409 because the Cockpit answered in between, the terminal's decision stands (it already took effect) and a note in the conversation tells you what the Cockpit answered.
- If the broker says the Cockpit answered first (409 `permission_answered`), the Cockpit's answer applies, not the terminal's; if that answer does not arrive within 10 s the call is denied.
- Without a UI (print mode) only the Cockpit answer applies; with no answer within 10 minutes the call is denied. If the broker cannot be reached, a call without UI is denied at once, and with a UI the terminal decides alone.
- A deny blocks the tool call with a reason the model sees.
- Inbound messages are always delivered as follow-ups; if pi refuses one twice you get an error notice (the text stays in the Cockpit transcript).

## Develop

`npm run lint && npm test` (unit tests use a fake pi API and a fake client; no network). The extension is loaded by pi as TypeScript source.
