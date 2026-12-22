---
description: "Short for /sessionweave:remote-session-control: follow and drive this session from the SessionWeave Cockpit ([name] | off | status | help)"
disable-model-invocation: true
argument-hint: "[name] [--no-permissions] | off | status | help"
allowed-tools: mcp__plugin_sessionweave_sessionweave__remote_control
---

Call the `remote_control` tool of the SessionWeave MCP server (the `sessionweave` server of this plugin) exactly once. Then reply with the tool's text, exactly once, word for word. Write nothing before or after it: no summary, no bullet list, no rephrasing, no second copy. If the tool reports an error, reply with the error text the same way and stop.

The user's argument is: `$ARGUMENTS`

- If it is `off` or `stop`: call it with `{"action": "off"}`.
- If it is `help`: call it with `{"action": "help"}`.
- If it is `status`: call it with `{"action": "status"}`.
- Otherwise call it with `{"action": "on"}`. Do not pass a name or any other option: the plugin reads the name, `on` and `--no-permissions` from the user's own command line (a wrong option comes back as an error text), and refuses `on`/`off` for anything the user did not type.
