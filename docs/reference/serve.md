# serve

```bash
outcome-factory serve [--every s] [--port n]
```

Starts the API on 127.0.0.1 (port from the config, 7420 by default) and the controller loop. The loop pulls the tracker every `pullEverySeconds` (config; with none, the tracker adapter's `pollSeconds`, else 30; `--every` overrides it) seconds, and a new event wakes it at once. The keys the config schema marks `x-reload: live` (`paused`, `slots`, `workflows`, `lanes`, `pools`, `update`, `strays`, `pullEverySeconds`, `pullBackoffSeconds`, `pullBackoffMaxMinutes`, `learn`, `guard`, `meters`) and the runbook and workflow files reload on the next tick; an edit to one of those files alone reloads too. A `job` key (`code`, `tools`, `companions`, `screen`, `filing`) reaches job processes only: the controller, its agent for note replies, the planner routes and the learn pass keep their boot values. A `boot` key (`minFreeGb`, `port`, `db`, `snapshots`, `web`, `runbooks`, `classes`, `cors`, `webhooks`, `limits`, `api`, `adapters`) is fixed until a restart for the controller and for jobs alike: while a boot key differs from the one at boot, jobs keep the config they were pinned with. The repository list `adapters.repos` is live inside the `adapters` boot key: a repository added, changed or removed there takes its tickets on the next pull, with no restart (adding or removing the whole `repos` list still needs one). A reload that changes a `job` or `boot` key logs `restart needed: <key>` and shows it on the board as an alarm of the same text, until the key is put back or the engine restarts. The `x-reload` mark in the config schema is the one list of which key needs a restart. On SIGTERM or SIGINT, running steps finish or are recorded for resume.

Updates: a minute after start and then every 5 minutes, `serve` checks the latest GitHub release. When it is newer and this engine is a global npm install, it installs it and restarts on it at once. The restart does not stop or wait for running jobs: each job runs in its own process and keeps running, and the new engine leaves it alone while it holds its claim. If a job dies, the new engine resumes its run at the first unfinished step. Under a supervisor (the service, the Mac app: `OF_SUPERVISED=1`) the engine exits with status 75 and the supervisor starts the new version; on its own, it starts the new version itself. An app that manages the engine (the Mac app) sets `OF_ENGINE_HOME`: each version unpacks into `<OF_ENGINE_HOME>/<version>`, the `current` link switches to it in one rename, and the app starts `current/bin/of.mjs` again on exit 75. Before either switch, the new code must pass a health probe: it runs its own `init` and `serve` on a spare port with a scratch home and config, and must answer `GET /api/version` with its version (a global install is staged in a scratch npm prefix for this). A failed probe switches nothing: the running engine keeps its code and goes on, and the update reports `failed` with the reason (`check: ...`) in the engine log and in `outcome-factory update`. Turn it off with `"update": { "auto": false }` in the config, or `OF_UPDATE_AUTO=0` in the environment (an app that runs the engine sets it, and changes it while the engine runs through `PUT /api/update/auto`); `POST /api/update` installs a newer release at once even when it is off; `"update": { "everyMinutes": 30 }` changes the interval (5 minutes at least, so the checks stay far inside GitHub's 60 unauthenticated reads an hour); `"update": { "everyHours": 12 }` still works and wins when both are set.

| Flag | What it does |
| --- | --- |
| `--every` | Seconds between tracker pulls; a positive number, else `serve` exits with an error. Overrides `pullEverySeconds`; default 30. |
| `--port` | Port for the API. Sets `OF_PORT`, so it wins over the config port. |

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)

Stray pull requests: once an hour, `serve` looks for open pull requests on the engine's branches (`adapters.agent.branchPrefix`, `of/` by default) whose ticket has no live run and whose last run did not end done. Each is closed with a comment and a finding on its ticket. With `"github": { "strays": "adopt" }` under `adapters`, an open ticket keeps its pull request instead: the ticket starts again and its run reuses the pull request; one no open ticket can take is still closed. A ticket whose last `limits.startFails` runs (5 by default) all failed is not adopted again: its pull request is closed, and the finding says why.

Learning: with `"learn": { "everyHours": 24 }` in the config, `serve` runs the learning pass on that interval (off by default). The pass reads the runs that ended since the last pass and asks the agent for lessons; each one is stored as proposed, with the runs it came from. `outcome-factory learn` runs one pass now. A lesson is added through `POST /api/lessons` (see [the API](../api.md#lessons)), as proposed or kept; a text already stored is not added again. Kept lessons go into every agent prompt of their scope. The owner keeps or retires lessons through `POST /api/lessons/:id`.

Faults: an engine fault leaves one reason where `status`, `doctor` and the API read it. A tick that throws, a config reload that fails, a snapshot that fails, a job that cannot load and a tick that has not finished for `limits.recheckMinutes` each keep one alarm, keyed `engine:<what>`, with a count; the next success clears it. A boot that fails (a bad migration, a runbook the check refuses, a port in use) writes its reason to `boot-failed.txt` beside the work database, and the next good boot removes it. A migration that fails drops the copy it took first and prunes nothing, so a boot that fails again and again never rotates the good snapshots away.

What grows and what prunes it:

| Store | Pruned |
| --- | --- |
| `events` | Never. A kernel trigger keeps them append only, on purpose; the questions the engine asks of them read an index. |
| `entries`, `steps`, `runs`, `run_inputs`, `blobs`, `outcomes`, `lines`, `lessons` | Never. Each tick reads only the open runs, the unhandled events and the runs that still need a disarm. |
| `alarms` | One row per key; a recovered alarm keeps its row with count 0. |
| `meta`, intake `kv` | One row per cancelled run that opened a pull request (`disarmed:`) and one per tracker issue; never pruned. |
| Snapshots of the work database (`<db>.snapshots/`) | The newest 5, the newest copy from before a migration and the newest copy of each of the last 7 days are kept. With `snapshots.copyTo` (a folder, on another disk or volume; boot key) in the config, each hourly snapshot is also copied there and the same rule prunes that folder; a copy that cannot be written there raises the `snapshot` alarm and leaves the copy beside the database as it is. |
| Pinned configs (`.config-*.json`) | Removed after an hour, by the serving engine. |
| `serve.log` | Rotated at 10 MB, 5 files kept. |
| Worktrees | Removed when the run ends; a run that waits keeps its worktree. |
| `of/*` branches | Deleted only for a done run whose tip is on the remote. |
