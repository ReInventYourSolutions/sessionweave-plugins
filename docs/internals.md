# sessionweave-plugins: internals and reference

The short guide (what it is, quick start, limits per runtime) is the [README](../README.md); this file is for people who change or audit the code.

Runtime plugins that connect a running agent conversation (Claude Code, opencode, pi) to a
[SessionWeave](https://github.com/ReInventYourSolutions/sessionweave-broker) broker for
remote session control: follow and drive the conversation from the Cockpit, and exchange
`@rs-…` messages between remote sessions of the same account.

## Packages

- `packages/core` (`@sessionweave/remote-core`): the shared TypeScript client every runtime plugin uses (REST, events WebSocket, transcript batching, injected-text wrappers, state files). Node >= 22 (tests use `--experimental-strip-types`, so 22.6+). Run `npm ci && npm run lint && npm test`. `npm run build` emits `dist/`. The built output of core (`packages/core/dist`, loaded by the pi and opencode plugins) and the Claude Code bundles are committed, because a `pi install git:` runs `npm install --omit=dev` (no TypeScript, no `prepare`); CI checks they match the sources and that a production install from a git checkout loads (`npm run check:git-install`). Rebuild with `npm run build` after changing core or the Claude Code sources, and commit the result.

- `packages/pi` (`@sessionweave/pi`): the pi extension. See its README for install, resume and the permissions policy. The repo root also carries the `pi` manifest, so `pi install git:github.com/ReInventYourSolutions/sessionweave-plugins` works.

- `packages/claude-code` (`@sessionweave/claude-code`): the Claude Code plugin (channel MCP server plus hooks). The repo root is also a Claude Code marketplace named `sessionweave`: `/plugin marketplace add ReInventYourSolutions/sessionweave-plugins`, then `/plugin install sessionweave@sessionweave`. See its README.

## Core API

- `new RemoteClient({brokerUrl, accountToken, persist?, reconnect?, transcriptIntervalMs?})`
  - `register({name?, runtime, agentLabel, machine, inbound, permissions, reclaimToken?, previousId?})` returns a `Registration`. On a resume pass the saved ID as `previousId` together with `reclaimToken`: it is sent as `name`, so a broker that lost the token (restart, over an hour) grants the same ID by name if it is still free, else a new one. `agentLabel` and `machine` are cut to the broker's 80 characters.
  - `connect(onMessage, onPermissionAnswer, {onState?, onExpired?, onError?, onSent?})` opens the events WebSocket and keeps it open: backoff from 500 ms doubling to 10 s, inside the broker's 120 s grace; duplicate suppression; acks.
  - `postTranscript(entries)` is batched, at most one POST per 500 ms.
  - `send(to, text)` is the peer send (`to` with or without `@`). Also `askPermission`, `answerPermission(id, decision, "terminal")`, `end()`, `close()`.
  - `RemoteError {code, status, message}`: every broker error is thrown with its code (`remote_session_not_found`, `remote_session_unreachable`, `rate_limited`, ...), never swallowed.
  - A `remote.renamed` event updates the client's current id and calls `persist`.
- `wrapInbound(msg)` (use this for every `remote.message`): owner wording only for `origin === "cockpit"`; any other origin is a peer from `@unknown`. `wrapCockpit(text, from?)`, `wrapPeer({from_rsid, from_label, text})`, `wrapSent(rsid)`: the exact injected text. `wrapRemoteSent({to, text})`: the informational record for the `remote.sent` event (the owner wrote `@rs-x ...` in this conversation's Cockpit chat): `[SessionWeave · the owner sent this to @rs-x from this chat — its reply will arrive as a message from @rs-x.]` plus the escaped body; no action is requested. pi delivers it with `deliverAs: "nextTurn"` and opencode with a non-waking synthetic message (no turn is started); Claude Code has no such mode, so its channel message adds "This is only a record: no action is needed."
- `displayTool(name)`: `mcp__<server>__<tool>` as `<tool> (<server>)`, any other name unchanged. `isOwnRemoteTool(name)`: this plugin's own `remote_send` / `remote_control` (bare, or as an MCP tool of the `sessionweave` / `plugin_sessionweave_sessionweave` server): their calls are plumbing and no runtime mirrors them to the transcript.
- `parseMention(line)`: `@rs-<id> <text>` gives `{to: "rs-<id>", text}`, else null.
- `loadState` / `saveState(runtime, conversationId, ...)`, `loadConfig` / `saveConfig`: files under `~/.sessionweave/remote/` (directories 0700, files 0600). `SW_URL` and `SW_ACCOUNT_TOKEN` override `config.json` (`{broker_url, account_token}`, written by the Cockpit's "Connect an agent" line). The saved token goes only to the broker saved with it: without `SW_ACCOUNT_TOKEN`, a `SW_URL` for which `sameBroker(SW_URL, broker_url)` is false throws a `ConfigError` naming the two hosts; a saved token without `broker_url`, or one that is not printable ASCII without spaces, is not used. `sameBroker(a, b)` compares scheme, host (any case), effective port and path after removing trailing `/` and one trailing `/mcp` (the same rule as the Python client), and is false for anything that is not an http(s) URL. The returned `brokerUrl` has no trailing `/mcp`. `loadConfig` reads the file on every call, so a config pasted while a runtime is running is used by the next command, no restart; when nothing is configured it throws a `ConfigError` whose message is the instruction shown to the user (ask your agent to "install SessionWeave", or run `npx -y @sessionweave/setup` in a terminal, then run the command again). Token rotation: a new token cannot act for sessions registered by the old one until the plugin registers again (restart or resume).

## Security notes for plugin authors

- **Injected text.** The body of a Cockpit or peer message is untrusted. The wrappers keep the text intact (ZWJ emoji, ZWNJ scripts and variation selectors survive) except that these are removed: C0/C1 control characters other than newline and tab, the Unicode TAG block U+E0000-E007F (hidden ASCII), bidi embeddings/overrides/isolates and U+FFF9-FFFB; U+2028/2029 become newlines. For detection only, each body line is folded (NFKD, lower case, a compact confusable map for look-alikes of the letters of `sessionweave` and of `[`, tag characters read as the ASCII they spell, format/combining/space/default-ignorable/filler code points, lone surrogates, U+FFFC and U+FFFD removed); if the folded line contains `[sessionweave` anywhere, the whole line is escaped by prefixing a backslash. The confusable map is deliberately small, not a full UTS#39 engine. In the peer header `from_rsid` must be a valid `rs-` id (else `unknown`) and `from_label` is limited to `[A-Za-z0-9 ._·-]`, 80 characters.
- **No re-posting of injected messages.** The broker writes each delivered message into the transcript itself (role `user`, with its origin). Plugins mirror only the agent's own conversation: prompts the user typed, assistant text and tool summaries. Never post a message you injected, or it shows twice.
- The account token is never logged and never appears in error messages.
- The token a plugin uses is an agent's token: it cannot answer permission prompts (only a broker token with the `remote_owner` capability, the Cockpit's, can) and it cannot mint one that can. It cannot send as the owner either: the broker delivers an account-token send from it as a peer message, and only from a remote session that same token registered. Never put the Cockpit's token on the agent's machine.

License: Apache-2.0.

`scripts/live-smoke.mjs` is a manual end-to-end check against a real broker in account mode (`SW_URL`, `SW_ACCOUNT_TOKEN`); it is not part of `npm test`. The client sends a WebSocket ping every 30 s and treats a missing pong within 10 s as a dropped connection.
`RemoteClient.connect()` never rejects, so a host process never sees an unhandled rejection. It resolves with `"connected" | "expired" | "closed" | "superseded"`; on expiry `client.expired` is true, `remoteSessionId` is null and `onExpired(reason)` is called with `"grace_expired" | "not_found" | "refused" | "removed"`. Re-register with the reclaim token to continue.
