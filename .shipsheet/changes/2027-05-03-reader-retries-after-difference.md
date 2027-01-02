---
kind: fix
---
A reader that one live difference from a full read switched off stayed off until the next engine start, so every window read went to the engine (the slow reads of tickets, a ticket, stats, questions and config all said `reader-off`). The engine now runs the reader's trial again once the difference is 10 minutes old and the last record 30 minutes old, and a pass switches the reader on with no restart. The replay of the reader trial also compares `GET /api/config` and one `GET /api/tickets/{id}` after each change, so a difference on those routes fails the trial and not a live read.
