# memory

```bash
outcome-factory memory [--json | --window | --overhead | --mark <label>]
```

Walks the process tree of the serve process and the app, and prints the resident memory (RSS) by part, in MB: `serve`, the other children of serve, the `app window` and its `app web view` (on macOS, the WebKit processes that `launchctl print pid/<app>` lists under the app), and for each job its `wrapper` (job-process.mjs), its `agent (claude)`, each `tool server` under the agent (with that server's own children), the `agent commands` (the shells the agent runs and what they start) and the `wrapper helpers` (the group watcher, `gh`, `git`). The last line names the 3 biggest parts, with a job part summed over every job. A shared page counts once in each process that maps it, so the total is an upper bound.

Serve is the engine that `status` names; with none, the first `of.mjs serve` process. The app is serve's parent, when serve was started by the app.

| Flag | What it does |
| --- | --- |
| `--window` | Print the highest memory of the app web view in the last 24 hours, in bytes, as one number. |
| `--overhead` | Print the highest memory of everything except the agents, their tool servers and their commands, in bytes, as one number. It reads only the readings with 8 or more running jobs, counts the wrappers and helpers of a reading with more jobs as eight jobs, looks back to the last switch (`--mark`, or the first start of a new version) and at most 7 days. |
| `--mark <label>` | Record that a memory change went live. `--overhead` counts from then. |
| `--json` | Print JSON: `{ parts, jobs, total }`, each part `{ part, pids, rss }` with `rss` in KiB, each job `{ run, pid, parts, rss }`. |

The engine writes a reading every 5 minutes to `memory-log.jsonl` beside the database: the bytes of each part, the number of running jobs and the engine's own CPU since the last reading (`cpu`, percent of one core). It keeps 14 days, about 1 MB. `--window` and `--overhead` read that file. With under 20 hours of readings in their range, or for `--overhead` no reading with 8 or more jobs, each prints an error and exits 1, with no number.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
