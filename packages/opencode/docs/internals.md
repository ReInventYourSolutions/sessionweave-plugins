# @sessionweave/opencode: internals and reference

Install, use and limits are in the [README](../README.md). This file has the details.

opencode v2 plugin for SessionWeave remote session control: follow a running opencode session and drive it from the Cockpit, and exchange `@rs-…` messages with other remote sessions of the same account. Built on `@sessionweave/remote-core`. Needs opencode 2.x (v1 `@opencode-ai/plugin` plugins are a different API) and Node/Bun as shipped with opencode.

## Install

Configure the broker once with the line the Cockpit gives you (Remote sessions → Connect an agent), which writes `~/.sessionweave/remote/config.json` (`{"broker_url": "...", "account_token": "..."}`, mode 0600); `SW_URL` and `SW_ACCOUNT_TOKEN` in the environment of the opencode server also work. The file is read each time you run the command, so no restart is needed after pasting it.

```bash
# from the npm registry (opencode installs it and edits the global config).
# Needs both packages published: @sessionweave/remote-core first, then @sessionweave/opencode.
opencode plugin add @sessionweave/opencode
opencode plugin list
```

A Git package specifier cannot work: the plugin is a subfolder of a monorepo and depends on `@sessionweave/remote-core`. Until the packages are on npm use one of the local forms below. Publishing: `npm publish -w packages/core` (its `prepack` builds `dist/`), then `npm publish -w packages/opencode`.

Or add it by hand to the opencode config (`~/.config/opencode/opencode.json`, key `plugins`, plural):

```json
{ "plugins": ["@sessionweave/opencode"] }
```

From a local checkout of the plugins repo (after `npm ci`; this form is the one tested live with opencode 2.6.1):

```json
{ "plugins": ["/path/to/sessionweave-plugins/packages/opencode"] }
```

A plugin file works too: `~/.config/opencode/plugins/sessionweave.ts` containing `export { default } from "/path/to/sessionweave-plugins/packages/opencode/src/plugin.ts";`. Restart the opencode server (or the TUI) to load a new plugin. opencode shares one background server between TUIs; the plugin keeps one remote session per opencode session inside it.

## Use

- `/remote-session-control [name] [--no-permissions]` turns remote control on for THIS session only (ID `rs-<name>`, or `rs-` plus 4 hex characters). Then open the Cockpit. `/remote-session-control off` ends it and forgets the saved state.
- Messages from the Cockpit or a peer arrive as a normal user message (`[SessionWeave · from the Cockpit] ...`), queued behind a running turn; an idle session wakes up for them. When the owner wrote it in another remote session's chat (`@rs-x text`), the header reads `[SessionWeave · from the Cockpit, written in @rs-x's chat (label) — to answer, use the remote_send tool with to="@rs-x".]`; it keeps Cockpit authority.
- When the owner writes `@rs-x text` in this session's Cockpit chat, the broker delivers it to `@rs-x` and tells this plugin; the session gets `[SessionWeave · the owner sent this to @rs-x from this chat — its reply will arrive as a message from @rs-x.]` plus the text as a non-waking message (it shows when the session next runs; no turn is started for it). It is a record, not a request.
- Type `@rs-<id> your message` at the start of a prompt to send it to another remote session. opencode v2 cannot cancel a prompt without an opaque error, so the prompt is rewritten: the model sees only `[SessionWeave · sent to @rs-<id>]` (or the broker error: not found, unreachable, rate limited), never your text. A prompt starting with `@rs-` that is not a valid `@rs-<id> <text>` is refused the same way, never passed on as an instruction.
- The model answers a peer with the `remote_send` tool (`to="@rs-<id>"`); the tool answers "Not sent" in sessions without remote control.
- Typed prompts, assistant text and tool summaries are mirrored to the Cockpit. Messages the plugin injected are not mirrored again: the broker already records them.

Plugin notices (on, off, errors) are non-user messages. The answer to a command you typed runs a short model turn so it shows at once; later notices (expiry, a message that could not be delivered, a permission note) show when the session next runs, because a plugin cannot draw a toast in the TUI.

## Resume

The remote session ID and reclaim token are saved per opencode session under `~/.sessionweave/remote/opencode/<session id>.json`. Resume the conversation with:

```bash
opencode --session <session id>      # or: opencode --continue   (--standalone for a private server)
```

The same remote session ID is reclaimed (without blocking that prompt) on the first prompt of that session after the server started (no command needed); until then the Cockpit shows it offline. If the ID was released meanwhile (offline for more than 120 s and taken by someone else) the session gets a new ID and you are told. If remote control stops for good you are told; run `/remote-session-control` again.

Whether Cockpit approval was on is saved with the ID, so a resume never turns it back on after `--no-permissions` (state files without the flag resume with it off).

## Permissions

opencode has its own permission prompts, so nothing is gated by the plugin. While remote control is on with permissions (the default; `--no-permissions` turns it off), every opencode permission request of that session is also sent to the Cockpit: the full request (action, resources, message, metadata) with every control, format, bidi or unassigned character made visible, cut head…tail to 2000 characters. The first answer wins: a Cockpit allow/deny answers opencode (`once` / `reject`); an answer in opencode's own prompt is posted to the broker as `source: "terminal"`. opencode refuses a second answer to a request, so the first one stands; when the Cockpit and the terminal disagree you get a note in the session saying which one was applied. If the broker cannot be reached, opencode's own prompt keeps working. Permission requests of subagent (child) sessions are not relayed.

## Develop

`npm run lint && npm test` (unit tests use a fake plugin context and a fake client; no network). opencode loads the plugin as TypeScript source (`src/plugin.ts`, `Plugin.define({id: "sessionweave", setup(ctx)})`). `effect` is a peer dependency and is not bundled.
