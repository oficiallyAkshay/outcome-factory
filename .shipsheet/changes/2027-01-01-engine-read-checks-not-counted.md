---
kind: fix
---
`slots check --here-only` no longer counts a proof check whose open lines are all read on the engine machine: each reads that machine's own board file or log, so the check runs there. It is exempt by what the lines declare (`readOn`), never by ticket id; a check with any line read elsewhere or anywhere stays counted. The cause shows as `reads-engine-machine` in the list.
