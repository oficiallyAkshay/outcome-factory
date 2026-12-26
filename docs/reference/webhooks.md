# webhooks

```bash
outcome-factory webhooks register [--config <file>]
```

`webhooks register` makes the Linear webhook (with a Linear tracker) and a GitHub webhook for each GitHub repository, so events arrive at once and the timed reads become a slow fallback (`webhooks.fallbackMinutes`, 10 by default). It needs `webhooks.publicUrl`, the public address that reaches this engine. Restart the engine to use the webhooks. A second run updates the webhooks that are there.

## GitHub only, on a door of its own

Set `webhooks.port` and `webhooks.githubUrl` to open nothing but the GitHub webhook to the internet. The engine then listens on `127.0.0.1:<port>` and answers `POST /hooks/github` only; point the tunnel at that port, and give its public https address as `githubUrl`. The app, the API and the Linear webhook stay private.

## What the messages change

- A message about a pull request that waits for its merge, or about main, starts the engine's look at that repository. With no message, the look comes every 5 minutes in place of every 30 seconds.
- A look asks for the runs of a pull request whose runs had all ended, and are no longer among the newest 100 of the repository, only when a message names it, or after 5 minutes.
- The GitHub poll of a repository whose messages arrive runs once per `webhooks.fallbackMinutes`.
- The runner watch moves a CI job that waits more than 3 minutes for a Railway runner to GitHub. Where job messages arrive, it reads the queued runs when a job or run a message told of reaches 3 minutes, and otherwise once per `webhooks.fallbackMinutes`. A job no message told of is found by that backup read: the repository is then read every `githubPollSeconds` again and an alarm is raised, until a message comes. So after a total loss of messages only the first job can wait up to the backup time (`webhooks.fallbackMinutes`) plus 3 minutes. The first pass after a start reads at once. A repository that has sent no job message is read every `githubPollSeconds` (30 by default): run `webhooks register` again on a webhook made before job messages were asked for. The runner variable is read every 5 minutes either way.
- Just before a merge, the head and the checks are still read from GitHub.
- When a backup read finds a change that no message told of, the engine reads that repository at full speed again and raises an alarm. The next message ends both. A repository that never sent a message is read at full speed.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
