# claude

```bash
outcome-factory claude [status] [--check] [--json]
outcome-factory claude login [--console]
```

Finds Claude Code and checks that it is signed in, on any setup. `status` prints where the CLI is and how it is signed in, and exits 0 when it is signed in, 1 when not. `--json` prints one line the Mac app reads: `found`, `path`, `version`, `source` (`path`, `known` or `desktop`), `auth` (the CLI has the `auth` command), `loggedIn`, `method` (`claude.ai`, `console`, `api_key`, `oauth_token`, `third_party`, `cswap` or `none`), `how` (plain words), `logins` (claude-swap only), `next` (`install`, `update` or `login`), `fix` (one plain line), `works` and `error`.

`--check` adds one real call: a one-turn question to the small model with the environment the engine uses. `works` says whether it answered; `error` is the first line of what the CLI said. A login can be set and dead; this is the proof. With `--check` the exit code is 0 only when the call worked. `doctor --live` does the same check.

`login` runs `claude auth login` (add `--console` for an Anthropic Console account) in your terminal. When Claude Code is not installed it prints the install line and exits 1.

## Where it looks

When the engine starts from the Mac app, launchd or systemd, `PATH` is bare and nothing from your shell's rc file (`~/.zshrc`) is loaded. So the engine reads your shell once, as a login shell, and takes its `PATH` folders and the variables Claude Code needs to reach Claude: `CLAUDE_CONFIG_DIR`, a gateway (`ANTHROPIC_BASE_URL`), Bedrock and Vertex settings, proxies. It then looks for a `claude` that runs (`--version`), in `PATH`, `~/.local/bin`, `~/.claude/local`, Homebrew, npm, Volta, Bun, pnpm, asdf, mise, the newest nvm node, and the Claude desktop app's own copy. A broken shim is skipped. If `claude` disappears while the engine runs (an app update moved it), the next run looks again.

An `ANTHROPIC_API_KEY` or token in your rc file is imported only when Claude says it is signed out, or a gateway is set with no token. Otherwise a subscription user would be moved to API billing without noticing. A key kept in the Mac Keychain by the app (service `outcome-factory`) is always used.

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
| Bedrock, Vertex or a gateway | Export `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_USE_VERTEX` with the cloud's own variables, or `ANTHROPIC_BASE_URL` and a token, in your shell rc. |
| Old Claude Code | `claude update`. Versions before the `auth` command report `next: update`. |
| Not installed | `curl -fsSL https://claude.ai/install.sh | bash` |

The engine prints names of what it imported, never values, and never an email address.

`serve`, `tick` and `doctor` do this preparation themselves when the agent is Claude Code. Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
