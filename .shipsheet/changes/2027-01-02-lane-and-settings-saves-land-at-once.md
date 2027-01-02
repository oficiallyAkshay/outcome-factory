---
kind: fix
---
A lane save (POST /api/lanes/:id) and a settings save (POST /api/config) are now confirmed by a reader thread of the front process, so a board pass that holds the engine's thread no longer delays them. The lane save also stops building the whole board to write its answer. A save the front cannot confirm (the engine restarting, away or silent) is refused inside 1 second with saveRefused and a reason. The live-size load test now times the settings save too.
