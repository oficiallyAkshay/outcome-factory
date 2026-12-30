# slots

```bash
outcome-factory slots set <production-mac|railway|this-mac> <n>
outcome-factory slots check --three-counts
outcome-factory slots check --counts
outcome-factory slots check --sheets
outcome-factory slots check --unnamed
outcome-factory slots holds [--json] [--release <text>]
outcome-factory slots why [--json]
outcome-factory slots check --old-marks
outcome-factory slots check --mac-starts
outcome-factory slots check --unexplained
outcome-factory slots check --route-order --hours <n>
outcome-factory slots check --idle-waits [--hours n] [--list|--why]
outcome-factory slots check --here-only [--list] [--hours n]
```

The slot counts are three numbers, one for each place that runs work: `production-mac` (the slots on the production Mac, `adapters.agent.remoteSlots.slots`), `railway` (the Railway cells, `adapters.agent.burst.cells`) and `this-mac`. No total and no share of one is stored or read, and no count limits another. One table on the board keeps every change: the time, the name, the old value, the new value and the source (`app or API`, `command` or `first start`). The newest row of a name is the count in force. A write of the value already in force adds no row. The old rows named `total` and `other-mac` stay as the record; at the first start `this-mac` is the old total less the old `other-mac`, and `production-mac` is the old `other-mac`.

`slots set` writes one count and changes no other, through the same function as `PUT /api/config/slots` and `PUT /api/cells/limits`. `production-mac` and `this-mac` are 0 to 1000 and `railway` is 0 to `burst.maxCells`; a refused write changes nothing and says why. It also writes the settings file, so the file shows the same numbers. A build session may not run it: the command refuses when the run variable of a build session is set. Heat cuts only the count of the machine that is hot.

At the first start the engine seeds the table from what is in force (a board override wins over the settings file), with the source `first start`, and removes the old `cells:limit:` rows. After that a hand edit of a count in the settings file changes nothing and is never recorded: the engine raises one alarm that names both numbers and the command to run.

`slots check --three-counts` (also written `--counts`) prints one line for each counted run (ticket, step, start kind and time, the places that could have hosted it, and why it did not go there), then one number, 0 when all is well. It adds up the counts the engine uses that differ from their newest record or have none, the records after the first-start seed whose source is not `app or API` or `command`, the records whose old value differs from the new value of the record before, the records with another name, the records of the old `total` or `other-mac` written after the first record of `production-mac` or `this-mac` (the names only the new scheme writes; a `railway` record before it is checked as a chain), and 1 when there is no record or the engine gives no counts.

`slots check --sheets` prints one line for each counted run (ticket, step, start kind and time, the places that could have hosted it, and why it did not go there), then one number, 0 when each machine the counts and the cell records expect sent its own sheet in the last hour: see [lanes](lanes.md#sheets).

`slots why` prints one reason for each free slot and each waiting ticket, from the running engine (the same text as `GET /api/cells` and the card). `slots check --old-marks` prints one number: old marks and runs that stay by an old mark, tries of the last 24 hours whose needs or sheet differ from a second table, 1 when a ticket needs what a free-slot machine lacks and no refusal row of the last 24 hours says so, and 1 when no try was recorded in 24 hours. `slots check --unexplained` prints one number: free slots and waiting tickets with no reason or two, and tickets told to wait for a slot while a free slot may host them. Both print 0 when all is well.

`slots check --mac-starts` prints one number: the starts of runs that need a Mac since the last one that waited for the engine Mac while the other Mac had a free slot (all starts when none did). Each such start leaves one record with the Mac it ran on and whether it waited; nothing reads the records to decide.

`slots check --idle-waits` prints one number, the count. With `--list` or `--why` it first prints each counted wait as one row, then the count of each cause, largest first, then the count as the last line. Each row holds these fields: ticket (and run), the free places, the rule that kept it out, `cause`, `step`, `began` (when the wait began), `counted` (when it passed the limit), `restarted` (yes when the wait began before the engine's latest start), `waited` (seconds), `slots` (each place with its free count, its state — free, full, held or down — and whether it could host the step) and the code line that left it waiting. The count is how many waits over `limits.idleWaitSeconds` (120 seconds by default) the engine recorded in the last `--hours` (24 by default). On each tick the engine records every waiting run and every ready ticket whose next step a free slot of a place that is up could host, with the time it was first seen so; a ticket whose stream is full or off, or that waits for a blocker, a merge or an answer, is not recorded, and a slot that cannot host the step is not a free slot for it. A wait is counted once, when it passes the limit, and its record is kept on disk: ticket, run, step, each place with its free slots and state (free, full, held or down) at that moment, how long it waited, its cause and the line of code that left it waiting. A ticket that already has a waiting run is that run's wait, never a second one. `--list` and `--why` print the same rows. The engine also raises one alarm when, for two ticks in a row, a run has waited longer than the limit while a place that is up has a free slot. Side jobs and runs that wait for a pull request, an answer, another ticket or a time not yet come do not count. A free slot of the other machine or of a Railway cell counts for every waiting run that has not failed there. A free slot of this machine counts for a run only when the placement rule gives this machine that run: the run failed on every other place the settings hold ([where a run may go](lanes.md#where-a-run-may-go)). It never raises in the first 2 minutes after an engine start, and it clears itself when no run waits so.

`slots holds` lists the tickets that may not go to every machine, with the reason of each, and lets some go only when you ask: see [holds](holds.md).

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)

A repository in `adapters.agent.remoteSlots.railwayOnly` (also in `repos` while the command reads that list) runs only on a Railway cell: it waits for one and never takes a slot on the other Mac or this one.

`slots check --unnamed` prints one line for each counted run (ticket, step, start kind and time, the places that could have hosted it, and why it did not go there), then one number, 0 when every try names its machine and sheet. It adds up the agent steps sent in the last 24 hours (a stored prompt) with no try that names the machine and a sheet hash, the tries whose machine is not the engine Mac, the other Mac or a cell the engine knows, or whose sheet hash the engine did not keep for that machine, the tries of an ended or dead run with no `ended` value, the runs that hold a slot their row does not name, and 1 when no agent step was sent in that time. See [the API](../api.md#runs).

A new start and a run that goes on try the places in one order: a free Railway cell that can host the step, else the Production Mac when it has a free slot, else this Mac. The slot view reads the same decision, so a free slot says a ticket starts there only when the start gives it that slot. Each start and go-on leaves one record with the place it took and the places that had a free slot that could host it.

`slots check --route-order --hours <n>` prints one line for each counted run (ticket, step, start kind and time, the places that could have hosted it, and why it did not go there), then one number, 0 when every start and go-on of the last `n` hours (24 when left out) took the first place in that order that could host it. A record made before the order changed is judged by the order of its day. It adds 1 for each record that took a later place while an earlier one could have hosted it.

`slots check --here-only [--list] [--hours <n>]` prints one number alone, and with `--list` first one line for each counted run (ticket, step, start kind and time, the places that could have hosted it, and why it did not go there). The number is 0 when this Mac ran only what had to run here: the starts and go-ons of the last `n` hours (24 when left out) that took this Mac while the Production Mac or a Railway cell could have hosted them. It also counts each run that fell to this Mac after the Production Mac refused it for no lack of its own; its line has the kind `fall` and gives the refusal as the reason. A refusal that names a thing the sheet of the Production Mac lacks is not counted. Each run counts once.
