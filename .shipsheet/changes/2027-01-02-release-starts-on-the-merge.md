---
kind: fix
---
The release of the engine now starts on the push to main and no longer waits for the gate run of main. That run takes about 27 minutes, and a newer merge cancelled the run that waited, so a release came 9 to 21 minutes late or only with a later merge. A commit counts as passed when a merged pull request holds it, because the merge needed the required checks. Merges in a row give one release at the newest commit, which holds the older ones.
