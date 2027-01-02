---
kind: fix
---
A read that meets `database is locked` is tried again a few times inside the reading, and one that stays locked is a skipped reading, not a fault or a bad reading, so the streak and the switch stay. The trial file now keeps each switch-off and each skipped reading with its reason and time.
