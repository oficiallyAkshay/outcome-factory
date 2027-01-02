---
kind: fix
---
A reader trial the memory limit stopped rested a full day and nothing ran it again, so the reader stayed off on a stale failed record and the window's reads went to the engine. Such a trial now rests 30 minutes, then runs again by itself, and a pass switches the reader on with no restart. This does not yet cut the memory the trial holds.
