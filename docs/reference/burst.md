# burst

```bash
outcome-factory burst stop [--config <file>]
outcome-factory burst start [--config <file>]
```

`burst stop` is the owner's off switch. It closes the open burst and stops every Railway cell at once, a busy one too. It asks Railway to remove each cell, then reads the project to confirm the cell is gone. It prints one line for the burst and one count of the cells confirmed gone. A cell that Railway did not confirm gone gets its own line and an alarm, and the command exits 1; the engine asks again after a growing wait. A run that a stopped cell held goes back to the queue.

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
| `image` | `{ name, version }`: cells start from the published image ([the cell](../guides/cell.md)) instead of an upload. |
| `cellToken` | `{ vault, item, field }`, or `{ keychain: { service, account } }` (macOS login Keychain): the cells' token, given to the job command as `CELL_TOKEN` ([the client](../guides/cell.md#the-client)). |
| `was` | `{ project, environment, service }`: the project the cells ran in before a move. Its cells finish their work and stop there; new cells start in `project`. Swap the two to go back. |
| `upload` | The cell's code: `{ repo, paths, ref, dockerfile, cli }`. The engine takes the Dockerfile (`dockerfile`, default `Dockerfile`), every path its `COPY` and `ADD` lines name, and `paths` of the git repository `repo` at `ref` (default `origin/main`), and runs `railway up` (`cli`, default `railway`) into the copy. `paths` is for extra files: a new `COPY` line needs no change of it. |
| `upMinutes` | A cell not up in this time stops (default 10). |

Before it makes a copy, the engine checks that each of those paths is at the ref. A path that is not there fails the start, and the reason names it.

When the image build of a new ref fails (the cell ends FAILED, or a path is missing), new cells use the last ref whose cell came up, until the ref moves on. The reason of a cell that did not start holds the last error line of its image build, not only `FAILED`. The third failed start in a row raises one alarm with that reason, and the next starts wait 1, 2, 4 ... minutes, at most 15. The alarm clears when a cell is up.

A copy that gets no address or no code is removed. The engine never deletes the cell service itself: a cell record that names it is dropped on the next tick, and no run takes it.

`burst.cmd` (a list: the command and its arguments) is the job command of every call about a cell. With `railway.image` and no `cmd` it is this package's `cell/client.mjs`; else `remoteSlots.cmd` serves the cells too.

## When the Claude logins have no room

All Railway cells share the same Claude logins. When one cell refuses a job because no login has room ("no lane with room", "has no headroom"), the engine puts every Railway cell on hold, not that cell: the cell stays up and is not marked dead. While the hold lasts, no new cell starts and no job goes to Railway, and waiting jobs take a free slot on either Mac. The hold ends at the reset time the refusal names, or after 15 minutes when it names none. Then one cell takes one job as a recheck, and the hold is gone when a job there answers. `GET /api/cells` gives `burstNoRoomUntil` and `burstNoRoomReason` while it lasts. A refusal for another reason (a cell that is old or unreachable) still affects only its own cell.

## When Railway limits the calls

Railway limits the calls of one token: 1000 calls an hour on the Hobby plan ([Railway's API page](https://docs.railway.com/integrations/api)). When Railway answers 429 Too Many Requests, the engine holds every Railway call, of the tick and of `burst stop`, until the time Railway names. When Railway names no time, the hold is 1 minute, then 2, 4 and up to 60 minutes while the next call gets 429 too. The hold outlives a restart of the engine. It has one log line, and `GET /api/cells` gives `burstHeldUntil` and `burstHeldReason` while it lasts. When the hold ends, the stops go first, then the starts.

The engine keeps its calls low: it calls Railway on at most one tick every 30 seconds (it ticks about every 2 seconds), it reads the health of a cell that is up once a minute, and of a starting cell every 30 seconds, however often it ticks. It confirms all the cells it stopped with one read of the project. It asks a cell that is not confirmed gone again after 1, 2, 4 ... minutes, at most one hour. One busy hour with 4 cells and one cell that is never confirmed gone takes about 250 calls, under half of the Hobby limit. A start that a 429 or a restart cut off after Railway made its copy is found on the next read: the one new service in the project that no cell names is stopped.

When a ticket has waited 2 minutes for a cell, there is room for one, and no cell is starting or free, the board shows one alarm with the reason: the hold, the fault of the last start, or the cells not confirmed gone. The alarm clears when a cell serves the wait.

A cell runs one job at a time, and the job runner's cancel does not reach a cell. So when the engine stops a step on a cell (a cancelled run, a step past its limit), or the run ends while its job still runs there, the cell takes no new run and stops on the next tick. Railway's removal ends the job, and a new cell starts when a ticket waits for one.

## What a cell costs

Railway bills what an instance uses, each minute: $0.000463 for one vCPU and $0.000231 for one GB of memory (Railway's pricing page, read 2026-12-22). The cell service is held to 2 vCPU and 4 GB, and each copy takes that size, so a cell at full use costs $0.111 an hour. `dollarsPerCellHour` is 0.11.

`maxDollarsPerHour` is the most the burst may cost in one hour. The engine adds the cell-hours of each hour and multiplies them by `dollarsPerCellHour`. Each hour starts again from $0. Four cells for a whole hour cost $0.44, so the live cap is $0.45: it stops a burst only when more cell-time runs than the settings allow. A burst that the cap stopped raises one alarm and stays stopped until `burst start`.

## The live settings

[burst-live.json](burst-live.json) holds the burst block of the live engine, without the Railway ids:

| Setting | Value | Meaning |
| --- | --- | --- |
| `cells` | 4 | The cells the burst may run. After the first start this is the `railway` slot count in the change record ([slots](slots.md)): `PUT /api/cells/limits` and `outcome-factory slots set railway <n>` write it, 0 to `maxCells`, and a hand edit of the file does not apply. |
| `maxCells` | 4 | The most cells alive at once, whatever asks. |
| `endsAt` | `2027-01-03T19:00:00-05:00` | Jan 3 2027, 7 PM Eastern: every cell stops and no burst opens after it. |
| `idleMinutes` | 20 | A cell with no run for 20 minutes stops. |
| `maxDollarsPerHour` | 0.45 | The cost cap of one hour. |
| `dollarsPerCellHour` | 0.11 | The price of one cell for one hour. |

`tests/burst-settings.test.mjs` checks the file with the engine's settings check. A rehearsal uses the same block with `cells` 2 and `maxDollarsPerHour` 1. An `after` left in a block from an earlier version is not read.

## The order of the stop rules

`burst stop` acts at once. The other rules run on each tick, in this order:

1. A cell that was told to stop and is not gone is asked again, once its wait is over.
2. When the burst is closed or stopped, every cell stops.
3. At `endsAt`, every cell stops and the burst closes.
4. When the cost of this hour passes `maxDollarsPerHour`, every cell stops and the burst stops, with one alarm, until `burst start`.
5. A cell not up within `railway.upMinutes` (default 10) stops. A cell that goes down stops, and its run goes back to the queue.
6. A cell with no run for `idleMinutes` stops.
7. When the burst limit is lower than the cells alive, free cells stop; a busy cell finishes its run.

When the last cell has stopped, the burst stays open: the next ticket that waits starts a cell.

A cell that turns healthy is asked for its own sheet (`<cmd> sheet --host <cell address>`) before a step goes to it; a cell never holds `none`. A Railway slot with no running cell uses the newest sheet any cell sent, whatever its age. See [lanes](lanes.md#sheets).

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
