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
- `timeoutMin`: the longest job the command accepts (default 120). An agent step whose own limit is longer runs on this machine, in the run's worktree, so the other machine never kills it with its work half done; a run whose runbook holds such an agent step is placed in a local cell, so it holds no remote cell it cannot use. `downSec`: how long no run is placed there after a job that was not taken, or after 3 jobs in a row failed there with the same words (default 300). New runs start on this machine in that time. One failed job there holds only its own ticket: its step is tried again, and every other run starts as before.
- `steps`: on by default: the engine adds `--steps` to `run`, and the command writes one line on stderr for each step the agent there takes, in the form `step <text>`, for example `step Reading src/app.mjs`. Each such line becomes the run's live act on its card, masked like a local step's act (a 1Password value read in this process shows as `[secret]`), and is not part of a fault's reason. `false` turns it off: the command gets no `--steps`, and the card shows only `Queued on the other machine` and `Running on the other machine` until the step ends. A command whose name is `poolshark` (or `poolshark.mjs`) does not take `--steps`, so for it the default is off and `true` turns it on.
- `guard`: `{ "loadPerCore", "freeRatio" }`, the same limits as the local load guard; with no `guard`, `{ "loadPerCore": 1.5, "freeRatio": 0.1 }`. `false`, or an object with no limit in it, turns it off. The limits are read on the other machine's meter (`meters.remote`). While its load for each core is over `loadPerCore`, or its free share of memory is under `freeRatio`, no new run takes a remote cell: a new run takes a free local cell or waits. A run already there is never withdrawn for load. With no `meters.remote` source, or a meter older than three of its periods, the guard holds nothing. `GET /api/cells` gives `remoteHeldFor: "load"` while it holds.

The settings are live: a change to `slots`, `repos` or `home` in the file applies to the next placement with no restart, and `PUT /api/config/slots` sets the remote count with the machine total. A lower count stops no run on the other machine: no new run goes there until fewer run than the count.

A new run of a listed repository takes a remote cell while one is free, else a local cell. A run that goes on here after a wait or a stop takes a local cell only while one is free, and goes on before any new run; a run placed on the other machine keeps its place. When more runs are local than the local cells (the setting was lowered), none is stopped, and none starts or goes on here until the count is back under. Before each agent step the engine pushes the ticket branch; the command runs the agent in its own checkout of that branch and pushes its commits; the engine then fast-forwards the run's worktree, so the checks, the push and the pull request work as for a local run. The agent there names its last commit in its RESULT line (`"commit"`, or `null` for none). A commit the fetched branch does not hold, or a branch that came back with no new commit and no commit named, fails the step with the reason: the commit stays on the other machine, so the ticket is never closed as already on main. A picture the agent's RESULT names (a screenshot, the picture of a choice or a finding) comes back as one last commit on the ticket branch, with the message `of: pictures` and only picture files in it. The engine takes that commit off: it copies the pictures into the run's folder, hidden from git, and moves the branch on the remote back to the commit before it, so the pull request never holds them. A run with no repository of its own pushes nothing, so a step of it that needs a picture runs on this machine. A fetch or push that fails after the step makes the step wait and try again, without a new job and without a question to the owner. A step with 1Password items, with edits no commit holds, or with a limit longer than `timeoutMin`, runs on this machine. A remote step starts a fresh agent session each time, and shows no cost or model; it shows its live steps unless `steps` is off. A job that was not taken frees the run's place, and the engine places the run again in any free cell. An agent there that needs an app, a sign-in or a file only this machine has ends `blocked` with `"needs": "engine"`: the run frees its place, waits for a free local cell and runs the step here with that reason in its prompt, and every later run of the ticket is local. Nobody is asked; a step here that answers the same asks the owner like any blocked step. A stop cancels the job on the other machine. `GET /api/cells` lists every cell with its run and step.

`adapters.agent.burst` opens a burst of more cells when the other machine keeps finishing work:

```json
"agent": { "burst": { "after": 5, "cells": 4, "maxCells": 4, "endsAt": "2027-01-03T19:00:00-05:00", "idleMinutes": 20, "maxDollarsPerHour": 5 } }
```

The engine counts, in order of end time, the runs that ended done in a remote cell; a build run counts only when it also pushed its branch. A run that failed or was stopped, a done build with no pushed branch, a local run and a side job (filing, report, the watcher's look, the proof check) set the count back to 0; a run still working counts for nothing. At `after` in a row (default 5) it opens one burst: a burst row with `cells` asked (default 4, at most `maxCells`, default 4: the cell provider runs at most 4) and the state `starting`, and the kept event `burst-opened` for the cell provider. While a burst is open nothing counts. It closes when the provider says its cells are gone, or at `endsAt` (an ISO time, default Jan 3 2027, 7 PM Eastern); the count then starts again from 0. `idleMinutes` (default 20) and `maxDollarsPerHour` (default 5) go to the provider in the event. A bad value stops the start and names its field; a past `endsAt` is refused. `outcome-factory status` and `GET /api/cells` show the burst; `status --json` also gives `burst.streak`, the same runs in a row whether or not a burst is open. Without the block nothing changes.

With `burst.railway`, the burst's cells are Railway instances, a third place beside the remote and local cells:

```json
"agent": { "secretVaults": ["Builds"], "burst": { "dollarsPerCellHour": 0.11, "railway": { "project": "<project id>", "environment": "<environment id>", "service": "<service id>", "token": { "vault": "Builds", "item": "Railway", "field": "token" } } } }
```

Each tick, while a burst is open, the engine starts a copy of `service` through Railway's GraphQL API for each ticket that waits for a cell, up to the burst limit (`cells`) and never more than `maxCells` at once, counting cells not yet confirmed gone. The token is read from the vault the settings name (it must be in `secretVaults`) and is masked in every log line and alarm. A cell is a slot once Railway reads it up with an address; one not up within 10 minutes (`railway.upMinutes`) is removed, and the burst goes on with the rest. A ticket of a listed repository takes a free cell after the remote slots are full and before a local cell; a side job never does. An open burst adds its cell limit to the machine total the picks fill, so a waiting ticket asks for a cell. The job runner command gets `--host <cell address>` for a run on a cell. Stop rules, on every tick: a cell that held no run for `idleMinutes` stops; every cell stops at `endsAt` and when the burst closes; the burst closes when the cost of one hour (the cell-hours of that hour times `dollarsPerCellHour`, default 0.11) passes `maxDollarsPerHour`; each hour starts again from $0. `outcome-factory burst stop` stops every cell and closes the burst at once ([burst](burst.md)). A stop asks Railway to remove the instance, then reads the project to confirm it is gone; one that is still there raises one alarm, and the stop is asked again each tick. A cell that goes down while it holds a run is not used again, and the run goes back to the queue, as for a job that was not taken. With nothing running or waiting, no cell stays up; work that waits later in the same burst starts cells again.

The owner sets the limit of each remote source on its own: `PUT /api/cells/limits` with `{ "remote": 6 }`, `{ "burst": 2 }` or both (null goes back to the settings, `remoteSlots.slots` and `burst.cells`). It applies on the next tick with no restart; a lower limit starts nothing new and lets running work finish.
