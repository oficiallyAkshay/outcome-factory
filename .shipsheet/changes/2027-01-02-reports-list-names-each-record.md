---
kind: fix
---
`faults --reports --list` now adds one line for each repository with a record, naming its newest record's age, bad count and whether the read was complete, so the part that keeps the count at 2 shows on the engine. The count itself is unchanged; it is the bad count of the newest records, plus 1 for an old record, plus 1 for each counted repository with no record.
