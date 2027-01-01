---
kind: fix
title: Waits are written by the proof check on every check
sentence: What a line waits on is now written on every check of the line, by the proof check itself, so it no longer goes stale or starves on a busy board.
---
The separate `waiting` side job, its queue and its 30-minute and 6-hour rules are gone. Each check of an unmet line rewrites its rows from what code knows; the check's own agent step adds the scheduled runs and releases only when the line has no answer yet, its facts changed, or a time or ticket it named has passed. `GET /api/waiting` keeps its shape, and a work stream that is off still shows its rows under a stream-off row worked out when the route is read.
