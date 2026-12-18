---
description: Follow and drive this Claude Code session from the SessionWeave Cockpit (usage: [name] | off | status)
argument-hint: "[name|off|status]"
---

Call the `remote_control` tool of the SessionWeave MCP server (the `sessionweave` server of this plugin) exactly once, then report its answer to the user verbatim. Do nothing else.

The user's argument is: `$ARGUMENTS`

- If it is empty: call `remote_control` with `{"action": "on"}`.
- If it is `off` or `stop`: call it with `{"action": "off"}`.
- If it is `status`: call it with `{"action": "status"}`.
- Otherwise treat the argument as a name: call it with `{"action": "on", "name": "<the argument>"}`.

In your reply, state the remote session ID (`@rs-…`), whether inbound messages work, and — if the tool printed a `claude --resume …` command because channels are not active — repeat that command exactly, in a code block. If the tool reports an error, show the error text and stop.
