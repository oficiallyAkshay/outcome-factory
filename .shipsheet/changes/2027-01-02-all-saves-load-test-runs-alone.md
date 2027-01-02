---
kind: fix
---
The live-size load test of every save route (answer, layout, lane and settings saves: at most 1 of 40 over 1 second each) now runs alone in its own process, as the other load tests do, because the front process it starts exited as a test file when it shared a runner process.
