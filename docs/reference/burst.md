# burst

```bash
outcome-factory burst stop [--config <file>]
outcome-factory burst start [--config <file>]
```

`burst stop` is the owner's off switch. It closes the open burst and stops every Railway cell at once, a busy one too. It asks Railway to remove each cell, then reads the project to confirm the cell is gone. It prints one line for the burst and one count of the cells confirmed gone. A cell that Railway did not confirm gone gets its own line and an alarm, and the command exits 1; the engine asks again on each tick. A run that a stopped cell held goes back to the queue.

The serving engine does the stop (`POST /api/burst/stop`). With no engine serving, the command does it itself and reads the Railway token from the vault as the engine does.

A stopped burst stays stopped, over a restart of the engine too. No run and no time opens it again. `burst start` starts it again (`POST /api/burst/start`): the next tick opens a burst, and a ticket that waits starts a cell. It prints `the burst starts again on the next tick`, or `the burst was not stopped`. `outcome-factory status` shows a stopped burst and why it stopped.

## What a burst is

A burst is the time in which Railway cells may run beside the other machine. With `adapters.agent.burst` ([lanes](lanes.md)), the burst is open from the engine's first tick until `endsAt`. No count of runs opens it, and a time with no cell does not close it. While the burst is open, each ticket that waits for a cell starts one Railway cell, up to `cells` and never more than `maxCells` at once. A cell with no run stops after `idleMinutes`, and the next ticket that waits starts the next cell. Only three things close the burst: `endsAt`, the cost cap and `burst stop`. After the cost cap or `burst stop` it stays stopped until `burst start`. `outcome-factory status` and `GET /api/cells` show the burst and its cells.

## How a cell starts

A cell is a copy of one Railway service, the cell service (`burst.railway.service`). Railway answers a copy with the id of the service it copied, and the copy shows in the project a few seconds later with no address and no code. So the engine reads the project before and after the copy and takes the new service as the cell. It gives the cell an address. When the cell service was deployed by an upload (`railway up`), a copy has no code: `upload` names the code, and the engine sends it to each copy.

| `burst.railway` setting | Meaning |
| --- | --- |
| `project`, `environment`, `service` | The Railway ids of the project, its environment and the cell service. |
| `token` | Where the Railway token is: `{ vault, item, field }`. The vault must be in `adapters.agent.secretVaults`. |
| `upload` | The cell's code: `{ repo, paths, ref, cli }`. The engine takes `paths` of the git repository `repo` at `ref` (default `origin/main`) and runs `railway up` (`cli`, default `railway`) into the copy. |
| `upMinutes` | A cell not up in this time stops (default 10). |

A copy that gets no address or no code is removed. The engine never deletes the cell service itself: a cell record that names it is dropped on the next tick, and no run takes it.

The engine reads Railway at most once every 30 seconds: it ticks about every 2 seconds, and Railway allows 1,000 calls an hour on its Hobby plan. When Railway answers 429 (too many calls), the engine makes no Railway call until the time in Railway's `Retry-After` answer (else `X-RateLimit-Reset`, else one minute) and logs that time once. A `burst stop` in that time cannot reach Railway: each cell gets its alarm, and the tick asks again after the wait.

A cell runs one job at a time, and the job runner's cancel does not reach a cell. So when the engine stops a step on a cell (a cancelled run, a step past its limit), or the run ends while its job still runs there, the cell takes no new run and stops on the next tick. Railway's removal ends the job, and a new cell starts when a ticket waits for one.

## What a cell costs

Railway bills what an instance uses, each minute: $0.000463 for one vCPU and $0.000231 for one GB of memory (Railway's pricing page, read 2026-12-22). The cell service is held to 2 vCPU and 4 GB, and each copy takes that size, so a cell at full use costs $0.111 an hour. `dollarsPerCellHour` is 0.11.

`maxDollarsPerHour` is the most the burst may cost in one hour. The engine adds the cell-hours of each hour and multiplies them by `dollarsPerCellHour`. Each hour starts again from $0. Four cells for a whole hour cost $0.44, so the live cap is $0.45: it stops a burst only when more cell-time runs than the settings allow. A burst that the cap stopped raises one alarm and stays stopped until `burst start`.

## The live settings

[burst-live.json](burst-live.json) holds the burst block of the live engine, without the Railway ids:

| Setting | Value | Meaning |
| --- | --- | --- |
| `cells` | 4 | The cells the burst may run. |
| `maxCells` | 4 | The most cells alive at once, whatever asks. |
| `endsAt` | `2027-01-03T19:00:00-05:00` | Jan 3 2027, 7 PM Eastern: every cell stops and no burst opens after it. |
| `idleMinutes` | 20 | A cell with no run for 20 minutes stops. |
| `maxDollarsPerHour` | 0.45 | The cost cap of one hour. |
| `dollarsPerCellHour` | 0.11 | The price of one cell for one hour. |

`tests/burst-settings.test.mjs` checks the file with the engine's settings check. A rehearsal uses the same block with `cells` 2 and `maxDollarsPerHour` 1. An `after` left in a block from an earlier version is not read.

## The order of the stop rules

`burst stop` acts at once. The other rules run on each tick, in this order:

1. A cell that was told to stop and is not gone is asked again.
2. When the burst is closed or stopped, every cell stops.
3. At `endsAt`, every cell stops and the burst closes.
4. When the cost of this hour passes `maxDollarsPerHour`, every cell stops and the burst stops, with one alarm, until `burst start`.
5. A cell not up within `railway.upMinutes` (default 10) stops. A cell that goes down stops, and its run goes back to the queue.
6. A cell with no run for `idleMinutes` stops.
7. When the burst limit is lower than the cells alive, free cells stop; a busy cell finishes its run.

When the last cell has stopped, the burst stays open: the next ticket that waits starts a cell.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
