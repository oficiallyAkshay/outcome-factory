# claude

```bash
outcome-factory claude [status] [--check] [--json]
outcome-factory claude login [--console]
```

Finds Claude Code and checks that it is signed in, on any setup. `status` prints where the CLI is and how it is signed in, and exits 0 when it is signed in, 1 when not. `--json` prints one line the Mac app reads: `found`, `path`, `version`, `source` (`path`, `known` or `desktop`), `auth` (the CLI has the `auth` command), `loggedIn`, `method` (`claude.ai`, `console`, `api_key`, `oauth_token`, `third_party`, `cswap` or `none`), `how` (plain words), `logins` (claude-swap only), `next` (`install`, `update` or `login`), `fix` (one plain line), `works`, `error` and `kind`. `loggedIn` is `null` when Claude cannot say (an old CLI with no `auth` command): `next` is `update` and `fix` says runs work meanwhile if it is signed in.

`--check` adds one real call: a one-turn question with the environment the engine's runs use (the same variables, and the shell's API key only while Claude is signed out). It asks with the agent's configured model (`models.plan`, else `model`), the small model when none is set, and no `--model` for a Bedrock, Vertex, Foundry or gateway setup; a model the account may not use is asked once more with none. `works` says whether it answered; `error` is the first line of what the CLI said. `kind` says what was hit: `auth` (signed out), `limit` (a plan limit that resets: `works` stays true), `credit` (the Anthropic credit balance is empty: add credit or sign in with your plan), `model`, `other`, or `null` when the call worked and nothing was hit (also `null` with no `--check`, except `auth` for a signed-out answer). A login can be set and dead; this is the proof. With `--check` the exit code is 0 only when the call worked. `doctor --live` does the same check.

`login` runs `claude auth login` (add `--console` for an Anthropic Console account) in your terminal. When Claude Code is not installed it prints the install line and exits 1.

## Where it looks

When the engine starts from the Mac app, launchd or systemd, `PATH` is bare and nothing from your shell's rc file (`~/.zshrc`) is loaded. So the engine reads your shell once, as a login shell, and takes its `PATH` folders and the variables Claude Code needs to reach Claude. These go through by name prefix, from the shell and from the engine to every agent run: `ANTHROPIC_`, `CLAUDE_CODE_`, `AWS_`, `CLOUDSDK_`, `VERTEX_REGION_`, `CLOUD_ML_` and `GOOGLE_`, plus `CLAUDE_CONFIG_DIR`, the proxy variables (both cases), `NODE_EXTRA_CA_CERTS`, `SHELL` and `XDG_CONFIG_HOME`. The variables of a running Claude session (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_*` and the like) never go on, and neither do the engine's own tokens (tracker keys, `OF_*`, webhook secrets). It then looks for a `claude` that runs (`--version`), in `PATH`, `~/.local/bin`, `~/.claude/local`, Homebrew, npm, Volta, Bun, pnpm, asdf, mise, every nvm node version (newest first), and the Claude desktop app's own copy. Each is run with its own folder first on `PATH`, because an npm install starts with `#!/usr/bin/env node`. A broken shim is skipped. If `claude` disappears while the engine runs (an app update moved it), the next run looks again.

Keys in your rc file are handled by what they do to billing. A `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) is a login of its own and is always imported. An `ANTHROPIC_AUTH_TOKEN` is imported when `ANTHROPIC_BASE_URL` is set. An `ANTHROPIC_API_KEY` would move a subscription to API billing, so it is never put in the engine's environment: it waits in a side table, and each agent call adds it only while Claude says it is signed out (`claude auth status`, cached for 5 minutes and asked again at once after a lost login). Sign in later and the key stops being used. When Claude cannot say (no JSON from `auth status`), no key is added. A key kept in the Mac Keychain by the app (service `outcome-factory`) is your explicit choice and is always used.

A lost login (a 401, an `api_error` that names a credential or token, or Claude's own words such as "Please run /login", "sign in again", "Failed to authenticate") holds the run and raises the sign-in alarm at once; it does not fail the run. An empty credit balance holds it too, with the alarm "Your Anthropic credit balance is empty. Add credit, or sign in with your Claude plan." A spent plan limit is waited out, or the run moves to another login.

## Each setup

| Setup | What to do |
| --- | --- |
| One Claude login | Nothing. `claude auth login`, or the app's sign-in, once. |
| Logged out | `outcome-factory claude login`. The engine holds work and raises an alarm ("Claude is not signed in") until you do. |
| Claude desktop app only | Nothing to install: the engine uses the copy of the CLI inside the app and its login. |
| API key (Console) | `outcome-factory claude login --console`, or export `ANTHROPIC_API_KEY` in your shell rc, or paste it in the app. |
| Long-lived token | Run `claude setup-token`, then export the result as `CLAUDE_CODE_OAUTH_TOKEN` in your shell rc, or paste it in the app. |
| Several logins | Install claude-swap with two or more logins; the engine runs each job as one of them. `status` reports `cswap`. |
| Custom `CLAUDE_CONFIG_DIR` | Export it in your shell rc; the engine reads it from there and passes it to the agent. |
| Bedrock, Vertex, Foundry, Mantle or a gateway | Export `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` or `CLAUDE_CODE_USE_MANTLE` with the cloud's own variables, or `ANTHROPIC_BASE_URL` and a token, in your shell rc. |
| Old Claude Code | `claude update`. Versions before the `auth` command report `loggedIn: null` and `next: update`; `doctor` passes the login line with that note, since runs work if it is signed in. |
| Not installed | `curl -fsSL https://claude.ai/install.sh | bash` |

The engine prints names of what it imported, never values, and never an email address.

`serve`, `tick`, `doctor`, `learn` and `install` do this preparation themselves when the agent is Claude Code. Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
