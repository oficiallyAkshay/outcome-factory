# webhooks

```bash
outcome-factory webhooks register [--config <file>]
```

`webhooks register` makes the Linear webhook (with a Linear tracker) and a GitHub webhook for each GitHub repository, so events arrive at once and the timed reads become a slow fallback (`webhooks.fallbackMinutes`, 10 by default). It needs `webhooks.publicUrl`, the public address that reaches this engine. Restart the engine to use the webhooks. A second run updates the webhooks that are there.

## GitHub only, on a door of its own

Set `webhooks.port` and `webhooks.githubUrl` to open nothing but the GitHub webhook to the internet. The engine then listens on `127.0.0.1:<port>` and answers `POST /hooks/github` only; point the tunnel at that port, and give its public https address as `githubUrl`. The app, the API and the Linear webhook stay private.

## What the messages change

- A message about a pull request that waits for its merge, or about main, starts the engine's look at that repository. With no message, the look comes every 5 minutes in place of every 30 seconds.
- The GitHub poll of a repository whose messages arrive runs once per `webhooks.fallbackMinutes`.
- Just before a merge, the head and the checks are still read from GitHub.
- When a backup read finds a change that no message told of, the engine reads that repository at full speed again and raises an alarm. The next message ends both. A repository that never sent a message is read at full speed.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
