---
kind: fix
---
A loop report whose last fault was unknown now takes the code of its repeat (send-back, retry or redo), which the fault code table lists, so no loop ends as unknown. The same holds for the loop record of the run.
