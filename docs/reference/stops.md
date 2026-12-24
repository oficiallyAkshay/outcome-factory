# stops

```bash
outcome-factory stops --no-cause [--hours <n>] [--config <file>]
```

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
