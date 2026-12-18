# sessionweave-plugins

Runtime plugins that connect a running agent conversation (Claude Code, opencode, pi) to a
[SessionWeave](https://github.com/ReInventYourSolutions/sessionweave-broker) broker for
remote session control: follow and drive the conversation from the Cockpit, and exchange
`@rs-…` messages between remote sessions of the same account.

## Packages

- `packages/core` (`@sessionweave/remote-core`): the shared TypeScript client every runtime plugin uses (REST, events WebSocket, transcript batching, injected-text wrappers, state files). Node >= 22. Run `npm ci && npm run lint && npm test`. `npm run build` emits `dist/` (`npm ci` runs it too).

Plugins for pi, opencode and Claude Code are added next to it.

## Core API

- `new RemoteClient({brokerUrl, accountToken, persist?, reconnect?, transcriptIntervalMs?})`
  - `register({name?, runtime, agentLabel, machine, inbound, permissions, reclaimToken?})` returns a `Registration`.
  - `connect(onMessage, onPermissionAnswer, {onState?, onExpired?, onError?})` opens the events WebSocket and keeps it open: backoff from 500 ms doubling to 10 s, inside the broker's 120 s grace; duplicate suppression; acks.
  - `postTranscript(entries)` is batched, at most one POST per 500 ms.
  - `send(to, text)` is the peer send (`to` with or without `@`). Also `askPermission`, `answerPermission(id, decision, "terminal")`, `end()`, `close()`.
  - `RemoteError {code, status, message}`: every broker error is thrown with its code (`remote_session_not_found`, `remote_session_unreachable`, `rate_limited`, ...), never swallowed.
  - A `remote.renamed` event updates the client's current id and calls `persist`.
- `wrapCockpit(text)`, `wrapPeer({from_rsid, from_label, text})`, `wrapSent(rsid)`: the exact injected text.
- `parseMention(line)`: `@rs-<id> <text>` gives `{to: "rs-<id>", text}`, else null.
- `loadState` / `saveState(runtime, conversationId, ...)`, `loadConfig` / `saveConfig`: files under `~/.sessionweave/remote/` (directories 0700, files 0600). `SW_URL` and `SW_ACCOUNT_TOKEN` override `config.json` (`{broker_url, account_token}`).

## Security notes for plugin authors

- **Injected text.** The body of a Cockpit or peer message is untrusted. The wrappers remove control characters other than newline and tab, and put a backslash before any `[SessionWeave` that starts a body line (after optional blanks), so a body cannot forge a header. Header fields (`from_rsid`, `from_label`) lose control characters and every `[` and `]`.
- **No re-posting of injected messages.** The broker writes each delivered message into the transcript itself (role `user`, with its origin). Plugins mirror only the agent's own conversation: prompts the user typed, assistant text and tool summaries. Never post a message you injected, or it shows twice.
- The account token is never logged and never appears in error messages.

License: Apache-2.0.
