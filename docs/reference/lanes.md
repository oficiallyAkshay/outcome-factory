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

- `cmd`: the command and its first arguments. The engine calls `<cmd> run --kind judgment --repo <name> --branch <branch> --timeout <minutes>` with the prompt on stdin and reads the answer on stdout, and `<cmd> cancel <id>` to stop a job. Exit 0 is done; exit 2, 3 or 10 means the job never started; any other code is a failed job. Exit 2 is a call the command does not accept, such as a brief it refuses: the step runs on this machine at once, and every later run of the ticket is local. The command takes each brief whose only push is to the ticket branch. `<name>` is the last part of the repository's remote address.
- `slots`: the remote cells. The local cells are the machine total less this number.
- `repos`: the repositories (their names in `adapters.repos`) whose runs may go there. List only private repositories: the check for private words does not run on the other machine.
- `home`: optional, one name of `adapters.repos`. A run with no repository of its own (an outcome's review) then also takes a remote cell: it works there in a checkout of that repository's default branch and pushes nothing. Without it such a run is local.
- `timeoutMin`: the longest job the command accepts (default 120). An agent step whose own limit is longer runs on this machine, in the run's worktree, so the other machine never kills it with its work half done; a run whose runbook holds such an agent step is placed in a local cell, so it holds no remote cell it cannot use. `downSec`: how long no run is placed there after a job that was not taken (default 300).

The settings are live: a change to `slots`, `repos` or `home` in the file applies to the next placement with no restart, and `PUT /api/config/slots` sets the remote count with the machine total. A lower count stops no run on the other machine: no new run goes there until fewer run than the count.

A new run of a listed repository takes a remote cell while one is free, else a local cell. A run that goes on here after a wait or a stop takes a local cell only while one is free, and goes on before any new run; a run placed on the other machine keeps its place. When more runs are local than the local cells (the setting was lowered), none is stopped, and none starts or goes on here until the count is back under. Before each agent step the engine pushes the ticket branch; the command runs the agent in its own checkout of that branch and pushes its commits; the engine then fast-forwards the run's worktree, so the checks, the push and the pull request work as for a local run. The agent there names its last commit in its RESULT line (`"commit"`, or `null` for none). A commit the fetched branch does not hold, or a branch that came back with no new commit and no commit named, fails the step with the reason: the commit stays on the other machine, so the ticket is never closed as already on main. A picture the agent's RESULT names (a screenshot, the picture of a choice or a finding) comes back as one last commit on the ticket branch, with the message `of: pictures` and only picture files in it. The engine takes that commit off: it copies the pictures into the run's folder, hidden from git, and moves the branch on the remote back to the commit before it, so the pull request never holds them. A run with no repository of its own pushes nothing, so a step of it that needs a picture runs on this machine. A fetch or push that fails after the step makes the step wait and try again, without a new job and without a question to the owner. A step with 1Password items, with edits no commit holds, or with a limit longer than `timeoutMin`, runs on this machine. A remote step starts a fresh agent session each time, and shows no live steps, cost or model. A job that was not taken frees the run's place, and the engine places the run again in any free cell. An agent there that needs an app, a sign-in or a file only this machine has ends `blocked` with `"needs": "engine"`: the run frees its place, waits for a free local cell and runs the step here with that reason in its prompt, and every later run of the ticket is local. Nobody is asked; a step here that answers the same asks the owner like any blocked step. A stop cancels the job on the other machine. `GET /api/cells` lists every cell with its run and step.

`adapters.agent.burst` opens a burst of more cells when the other machine keeps finishing work:

```json
"agent": { "burst": { "after": 5, "cells": 4, "maxCells": 4, "endsAt": "2027-01-03T19:00:00-05:00", "idleMinutes": 20, "maxDollarsPerHour": 5 } }
```

The engine counts, in order of end time, the runs that ended done in a remote cell; a build run counts only when it also pushed its branch. A run that failed or was stopped, a done build with no pushed branch, a local run and a side job (filing, report, the watcher's look, the proof check) set the count back to 0; a run still working counts for nothing. At `after` in a row (default 5) it opens one burst: a burst row with `cells` asked (default 4, at most `maxCells`, default 4: the cell provider runs at most 4) and the state `starting`, and the kept event `burst-opened` for the cell provider. While a burst is open nothing counts. It closes when the provider says its cells are gone, or at `endsAt` (an ISO time, default Jan 3 2027, 7 PM Eastern); the count then starts again from 0. `idleMinutes` (default 20) and `maxDollarsPerHour` (default 5) go to the provider in the event. A bad value stops the start and names its field; a past `endsAt` is refused. `outcome-factory status` and `GET /api/cells` show the burst; `status --json` also gives `burst.streak`, the same runs in a row whether or not a burst is open. Without the block nothing changes.
