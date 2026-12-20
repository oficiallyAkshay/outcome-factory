# memory

```bash
outcome-factory memory [--json]
```

Walks the process tree of the serve process and the app, and prints the resident memory (RSS) by part, in MB: `serve`, the other children of serve, the `app window` and its `app web view` (on macOS, the WebKit processes that `launchctl print pid/<app>` lists under the app), and for each job its `wrapper` (job-process.mjs), its `agent (claude)`, each `tool server` under the agent (with that server's own children), the `agent commands` (the shells the agent runs and what they start) and the `wrapper helpers` (the group watcher, `gh`, `git`). The last line names the 3 biggest parts, with a job part summed over every job. A shared page counts once in each process that maps it, so the total is an upper bound.

Serve is the engine that `status` names; with none, the first `of.mjs serve` process. The app is serve's parent, when serve was started by the app.

| Flag | What it does |
| --- | --- |
| `--json` | Print JSON: `{ parts, jobs, total }`, each part `{ part, pids, rss }` with `rss` in KiB, each job `{ run, pid, parts, rss }`. |

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
