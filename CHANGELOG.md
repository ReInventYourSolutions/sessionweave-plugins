# Changelog

`@sessionweave/remote-core` and the Claude Code, opencode and pi plugins. The setup command has its own
[changelog](packages/setup/CHANGELOG.md).

## 0.2.0 (unreleased)

Update the plugin: 0.1.x sent the saved account token to whatever broker `SW_URL` named. A token saved for one
broker could reach another one.

- The saved token is used only for the broker saved with it: with `SW_URL` naming another broker the command stops
  and says so. `SW_ACCOUNT_TOKEN` still wins over the file.
- A saved token that is not printable ASCII is not used; a broker address with `?` or `#` is refused without being
  printed.
- "Not set up" says what to tell the agent, with the address of the broker you saved (https or this machine), else
  the public one. Of an address from `SW_URL` only the host and port are reported.
- To update: Claude Code `claude plugin marketplace update sessionweave` then
  `claude plugin update sessionweave@sessionweave`; opencode `opencode plugin update`; pi
  `pi update git:github.com/ReInventYourSolutions/sessionweave-plugins`. Then restart the agent.
