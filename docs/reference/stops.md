# stops

```bash
outcome-factory stops --hours <n> --unsaved [--config <file>]
outcome-factory stops --no-cause [--hours <n>] [--config <file>]
```

`stops --unsaved` prints one number: how many stops lost work, or may have. The goal is 0. It reads the database and changes nothing. `--hours` is the window (default 24).

Each cut of a run writes one `stopped` entry on its ticket, with its cause. A cut is a stop sign, a blocker, heat, a pause, a changed order, a cancel by the tracker, a time limit of a step, and a job that died (found at the next start). A run that ends by its own step's result is no cut. A second cut of one run is `stopped:<run id>:<n>`. The save of a stop writes its own `saved:<run id>:<n>` entry, marked `whole` only when every listed file was read back.

The number adds two parts:

| Part | Adds |
| --- | --- |
| Unsaved stops | Each `stopped` entry in the window with no whole `saved` entry of the same run, written at or after the stop and before the run's next cut. One stop written twice counts once. |
| Test stop | 1 when no test stop saved whole in the last 24 hours. |

## The test stop

Once a day the engine makes a throwaway repository and run folder in its scratch space. It writes a tracked edit, an untracked file, an ignored file, a `.proof/` file and a file that holds a key shape built at run time. It stops that run through the save a real stop calls, reads each file back, records the result with its time and removes the throwaway. It starts no agent and uses no run slot. A failed test stop raises one alarm. A test stop that cannot make its folder counts as not passed. A test stop that a restart cut runs again and leaves no folder behind. A day with no stops prints 0 only when the test stop passed.

## --no-cause

`stops --no-cause` prints one number: how many stops name no cause. The goal is 0. It reads the database and changes nothing. `--hours` is the window (default 24). It reads only records made since the engine first started with this rule; that time is stored once.

The number adds four parts.

| Part | Adds |
| --- | --- |
| Cancelled with no listed cause | Each run that ended cancelled with a cause that is not on the list (`CAUSES` in `src/stage.mjs`), or none. |
| `person` with no record | Each run stored with the cause `person` that has no entry with the key `person:<run>`. |
| Blocker question on a blocker that did not fail | Each blocker question still open whose blocker has no ended run, or whose latest ended run is not `failed`. |
| Rule not yet seen | 1 until one run has been cancelled with a listed cause. |

A database it cannot read prints no number and exits 1.

## Where a cause comes from

- The engine's own withdrawals store `heat`, `order`, `pause`, `sign`, `blocker`, `outcome`, `waits`, `moved`, `fix`, `parked`, `settled`, or the hold code of the ticket.
- A ticket closed as Done, or cancelled by the engine's own write, ends its runs as `ended`. A renumbered ticket stores `renumbered`.
- `person` is stored only with its record: a tracker read that shows a person's move, or `POST /api/runs/:id/cancel` from a caller that is not a build session.
- `POST /api/runs/:id/cancel` takes `{ "cause": "pause" | "restart" | "order" | "heat" }` and ends the run withdrawn under it. A build session must give one.
- A cancel that still arrives with no cause stores none. It is never given a made-up cause, and this command counts it.

Back to the [README](../../README.md) · [all commands](./)
