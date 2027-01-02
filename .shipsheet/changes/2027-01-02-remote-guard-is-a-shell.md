---
kind: fix
---
The guard that watches a step on the other machine is now a shell of about 1 MB, not a second node process of about 50 MB that stayed for the whole step. `memory` names it "remote guard".
