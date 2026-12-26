# slots

```bash
outcome-factory slots set <total|other-mac|railway> <n>
outcome-factory slots check --counts
outcome-factory slots check --sheets
outcome-factory slots holds [--json]
```

The slot counts are three numbers: `total` (the machine total, the config key `slots`), `other-mac` (the slots on the other Mac, `adapters.agent.remoteSlots.slots`) and `railway` (the Railway cells, `adapters.agent.burst.cells`). The engine Mac count is `total` less `other-mac`. One table on the board keeps every change: the time, the name, the old value, the new value and the source (`app or API`, `command` or `first start`). The newest row of a name is the count in force. A write of the value already in force adds no row.

`slots set` writes one count through the same function as `PUT /api/config/slots` and `PUT /api/cells/limits`. `total` is 1 to 1000, `other-mac` is 0 to `total` and `railway` is 0 to `burst.maxCells`; a refused write changes nothing and says why. It also writes the settings file, so the file shows the same numbers. A build session may not run it: the command refuses when the run variable of a build session is set.

At the first start the engine seeds the table from what is in force (a board override wins over the settings file), with the source `first start`, and removes the old `cells:limit:` rows. After that a hand edit of a count in the settings file changes nothing and is never recorded: the engine raises one alarm that names both numbers and the command to run.

`slots check --counts` prints one number, 0 when all is well. It adds up the counts the engine uses that differ from their newest record, the records after the first-start seed whose source is not `app or API` or `command`, the records whose old value differs from the new value of the record before, and 1 when there is no record or the engine gives no counts.

`slots check --sheets` prints one number, 0 when each machine the counts and the cell records expect sent its own sheet in the last hour: see [lanes](lanes.md#sheets).

`slots holds` prints each ticket that has a need a step gave, or a hold an earlier version wrote: the ticket, its stage, the need, the step, the time and the full reason. It only reads: no hold is let go ([where a run may go](lanes.md#where-a-run-may-go)).

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)

A repository in `adapters.agent.remoteSlots.railwayOnly` (also in `repos` while the command reads that list) runs only on a Railway cell: it waits for one and never takes a slot on the other Mac or this one.
