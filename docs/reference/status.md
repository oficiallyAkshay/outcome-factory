# status

```bash
outcome-factory status [--json]
outcome-factory status --github-limit wait [--hours 6] [--least 180]
outcome-factory status --github-limit refused [--hours 6] [--least 180]
```

Prints the ticket count by stage and what would start next, and how long ago the last tick finished. When a tracker pull or push is failing, it adds one line per failing call with the last error, how many times in a row it failed and when it last worked. Each engine fault on record (a failed boot, or any live alarm except a tracker one: a tick that throws, a failed config reload or snapshot, a job that cannot load, a tick that does not finish, a dropped event) adds a `fault:` line. The `what would start next` part says one reason for each free slot and each waiting ticket, the same text `outcome-factory slots why` and `GET /api/cells` give: a free slot reads `starts-next`, `no-ready-ticket`, `none-may-run-here`, `machine-down`, `over-load`, `no-fresh-sheet` or `heat`, and a ticket is never said to wait for a slot while a free slot may host it. When the config says `paused`, one `paused:` line says so. Each pause on record adds a `pause (<way>):` line with who set it, when and why (`unknown` when no author is on record); see [pause](pause.md). Each To Do ticket under an outcome that no work stream runs, held for more than a day, adds one `no line:` line with the `stream:` label that ties it to a line. With `adapters.agent.burst` ([lanes](lanes.md)), a `burst` line shows the open burst or how far the count has come, and a `burst streak:` line the remote runs in a row that ended well, and a `burst cells:` line the runs that ended done on a burst cell.

| Flag | What it does |
| --- | --- |
| `--json` | Print JSON: `{ engine, paused, pauses, stages, next, screen, tickAgeMs, faults, noLine, tracker, burst }`; `tracker` appears once a tracker call has run. `burst` appears with `adapters.agent.burst`: `{ open, stopped, cellDone }`, where `open` is the open burst or `null`, `stopped` is why the burst is stopped (`by hand` or `cost`) or `null`, and `cellDone` is `{ count, last }`: the runs that ended done on a burst cell, all bursts together, and the last 10 run ids. |

## status --github-limit wait

Prints one number: the minutes that 9 in 10 new pull requests waited at most, from the moment a run asked for its turn to the moment the pull request was open. The window is the last `--hours` (default 6). A pull request that is still in the queue counts with the wait it has had so far.

It prints `999` when fewer than `--least` (default 180) new pull requests were asked for in the window, and when the record has a gap: a run that asked more than an hour ago and neither opened nor gave its turn back, or a turn of the window from before the first ask was recorded. `999` means there is no number to trust, never a wait of 999 minutes. A turn that is given back (the run ended or was lost) is not a wait, and a run that GitHub refused keeps the time of its first ask.

The pace behind the number is the `github` row of `src/limiter.mjs`: new pull requests 60 seconds apart (60 an hour), with up to 3 turns of a quiet stretch carried over and never less than 10 seconds apart, so no hour holds more than 64. An urgent ticket (its own priority or that of an outcome above it) takes the first turn still ahead of a full queue. A ticket whose job has made 5 issues or more goes after the others that ask within 30 minutes of it, so it waits for them and never stops. After a refusal no turn is carried over.

## status --github-limit refused

Prints one number and nothing else: how many writes GitHub refused in the last `--hours` (default 6). It counts each refusal the limiter recorded for GitHub, of every kind of write (new pull request, comment, merge and the rest), not only new pull requests. It changes nothing.

It prints `999` when there is no number to trust, never a count of 999 refusals:

- fewer than `--least` (default 180) new pull requests were opened in the window;
- a turn of the window is from before the first ask was recorded;
- the hourly comparison of what GitHub shows with the turns the limiter gave (`src/write-audit.mjs`) does not cover the window end to end, its last pass is more than 2 hours old, or any pass of the window found a factory write that took no turn: a write that went round the limiter leaves no refusal row, so the count would be short;
- the record cannot be read.

A clean record with enough pull requests prints `0`.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
