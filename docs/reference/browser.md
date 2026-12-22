# browser

```bash
outcome-factory browser [--json] [--config <file>]
```

Prints the debugging address of the signed-in browser, or the reason a session may not attach (exit 1).

The signed-in browser is a Chrome the owner signed in to once, running on its own profile folder and a fixed debugging port. Set it in the private config: `adapters.agent.browser: { "port": 9333, "profileDir": "~/.outcome-factory/browser/signed-in" }`. Recent Chrome refuses remote debugging on its default profile, so this is always a dedicated folder. The engine does not start the Chrome: keep it running with a login job (the config repository holds one for each machine).

The check never trusts the port alone. It asks the Chrome on the port for its browser process, reads that process's `--user-data-dir`, and passes only on an exact match with `profileDir`. Before each agent run the engine does the same and gives the run `OF_BROWSER_CDP` (the address) or `OF_BROWSER_ERROR` (the reason). With no setting, the reason is that no signed-in browser is set up on this machine; `doctor` (its `signed-in browser` line) and `browser` print the same words. The shipped agent instructions tell a screen task behind a sign-in to read `OF_BROWSER_ERROR` before any other work and to ask with that reason, to attach to `OF_BROWSER_CDP`, never to type a password, and to keep writes in a local copy of the app. A second ticket stopped by the same browser reason joins the first ticket's question and takes its answer.

Back to the [README](../../README.md) · [all commands](./)
