# lanes

```bash
outcome-factory lanes [--json]
```

Lists the lanes with their mode, slots and what each one takes (the repositories or teams of a lane, the jobs of a pool).

| Flag | What it does |
| --- | --- |
| `--json` | Print id and mode as JSON. |

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)

## Remote slots

`adapters.agent.remoteSlots` lets some runs do their agent steps on another machine. It names one job-runner command and how many runs may be there at once:

```json
"agent": { "remoteSlots": { "cmd": ["poolshark"], "slots": 6, "repos": ["my-private-repo"], "timeoutMin": 120 } }
```

- `cmd`: the command and its first arguments. The engine calls `<cmd> run --kind judgment --repo <name> --branch <branch> --timeout <minutes>` with the prompt on stdin and reads the answer on stdout, and `<cmd> cancel <id>` to stop a job. Exit 0 is done; exit 2, 3 or 10 means the job never started; any other code is a failed job. `<name>` is the last part of the repository's remote address.
- `slots`: the remote cells. The local cells are the machine total less this number.
- `repos`: the repositories (their names in `adapters.repos`) whose runs may go there. List only private repositories: the check for private words does not run on the other machine.
- `home`: optional, one name of `adapters.repos`. A run with no repository of its own (an outcome's review) then also takes a remote cell: it works there in a checkout of that repository's default branch and pushes nothing. Without it such a run is local.
- `timeoutMin`: the longest job the command accepts (default 120). `downSec`: how long no run is placed there after a job that was not taken (default 300).

<<<<<<< HEAD
A new run of a listed repository takes a remote cell while one is free, else a local cell. Before each agent step the engine pushes the ticket branch; the command runs the agent in its own checkout of that branch and pushes its commits; the engine then fast-forwards the run's worktree, so the checks, the push and the pull request work as for a local run. The agent there names its last commit in its RESULT line (`"commit"`, or `null` for none). A commit the fetched branch does not hold, or a branch that came back with no new commit and no commit named, fails the step with the reason: the commit stays on the other machine, so the ticket is never closed as already on main. A picture the agent's RESULT names (a screenshot, the picture of a choice or a finding) is never committed to the ticket branch: the agent pushes it to a branch of its own, `pictures/<ticket branch>`, and the engine copies it into the run's folder, hidden from git, and deletes that branch. A transfer that fails makes the step wait and try the transfer again, without a new job and without a question to the owner. A step with 1Password items, or with edits no commit holds, runs on this machine. A remote step starts a fresh agent session each time, and shows no live steps, cost or model. A job that was not taken frees the run's place, and the engine places the run again in any free cell. An agent there that needs an app, a sign-in or a file only this machine has ends `blocked` with `"needs": "engine"`: the run frees its place, waits for a free local cell and runs the step here with that reason in its prompt, and every later run of the ticket is local. Nobody is asked; a step here that answers the same asks the owner like any blocked step. A stop cancels the job on the other machine. `GET /api/cells` lists every cell with its run and step.
=======
A new run of a listed repository takes a remote cell while one is free, else a local cell. Before each agent step the engine pushes the ticket branch; the command runs the agent in its own checkout of that branch and pushes its commits; the engine then fast-forwards the run's worktree, so the checks, the push and the pull request work as for a local run. The agent there names its last commit in its RESULT line (`"commit"`, or `null` for none). A commit the fetched branch does not hold, or a branch that came back with no new commit and no commit named, fails the step with the reason: the commit stays on the other machine, so the ticket is never closed as already on main. A step with 1Password items, or with edits no commit holds, runs on this machine. A remote step starts a fresh agent session each time, and shows no live steps, cost or model. A job that was not taken frees the run's place, and the engine places the run again in any free cell. An agent there that needs an app, a sign-in or a file only this machine has ends `blocked` with `"needs": "engine"`: the run frees its place, waits for a free local cell and runs the step here with that reason in its prompt, and every later run of the ticket is local. Nobody is asked; a step here that answers the same asks the owner like any blocked step. A stop cancels the job on the other machine. `GET /api/cells` lists every cell with its run and step.

`adapters.agent.burst` opens a burst of more cells when the other machine keeps finishing work:

```json
"agent": { "burst": { "after": 5, "cells": 8, "maxCells": 16, "endsAt": "2027-01-03T19:00:00-05:00", "idleMinutes": 20, "maxDollarsPerHour": 5 } }
```

The engine counts, in order of end time, the runs that ended done in a remote cell. A run that failed or was stopped, a local run and a side job (filing, report, the watcher's look, the proof check) set the count back to 0; a run still working counts for nothing. At `after` in a row (default 5) it opens one burst: a burst row with `cells` asked (default 8, at most `maxCells`, default 16) and the state `starting`, and the kept event `burst-opened` for the cell provider. While a burst is open nothing counts. It closes when the provider says its cells are gone, or at `endsAt` (an ISO time, default Jan 3 2027, 7 PM Eastern); the count then starts again from 0. `idleMinutes` (default 20) and `maxDollarsPerHour` (default 5) go to the provider in the event. A bad value stops the start and names its field; a past `endsAt` is refused. `outcome-factory status` and `GET /api/cells` show the burst. Without the block nothing changes.
>>>>>>> adeeff5d (Open a burst of more cells after five done runs in a row on the remote host)
