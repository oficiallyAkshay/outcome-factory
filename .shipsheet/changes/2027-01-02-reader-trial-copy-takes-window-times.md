---
kind: fix
---
The reader trial's copy of the engine now keeps the front process's window-time reports instead of answering each with a 409 and logging it, and the trial names the signal when its process is killed. The 409 lines filled the tail of the process's output and hid why the trial ended with no answer.
