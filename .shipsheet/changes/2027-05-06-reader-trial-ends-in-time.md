---
kind: fix
---
The reader no longer has a switch or a trial. Reads are answered by its own threads from the first start, so a difference, a failed trial or a restart no longer sends every read to the engine's main thread. The live comparison with a full read stays and raises an alarm. `trial run reader` is gone.
