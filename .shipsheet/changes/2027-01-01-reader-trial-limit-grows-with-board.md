---
kind: fix
title: Reader trial memory limit grows with the board
---
The reader trial stopped at a flat 1 GB of memory. A replay of a board of about 9,000 tickets peaked at 1.5 GB, so each trial failed as stopped, rested a day and the reader never switched on. The limit is now 1 GB plus the size of the board file over 512 MB, at most 3 GB.
