# Changelog

## 0.1.0 (unreleased)

First version: connect a machine to a broker by approving a link, save a token you already have, install the agent's plugin, and show what is set up.

In a terminal, without a command (or with `--broker URL` alone), it goes through every step with questions. A new token never revokes the one it was made with. "Already installed." says how to update the plugin.

Against a broker or a link that means harm:

- A login link is accepted only in the exact form `<page>#code=XXXX-XXXX&broker=<id>`, with nothing in the page address that a shell would act on. A code is accepted only in its own alphabet.
- The link carries `via=<broker address>`, the address setup connects through, and the same address is printed before it: the user checks that the approval page shows exactly that one.
- Every command setup prints starts with `cd ~ && `, so that a project's npm settings do not choose what runs.
- In a terminal, answering that the account is not yours stops there, with exit code 1.
- `--name` is checked against the broker's rule before any request.
- Text from the broker is not printed as part of the command's own sentences: unknown error codes are shown alone, a message without a code is quoted after "The broker says:", and account names are quoted.
