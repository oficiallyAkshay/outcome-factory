---
kind: fix
---
A reader trial whose process is killed or gives no answer is now recorded as stopped, so it rests 30 minutes and is tried again by itself. Before, it was recorded as a plain failure that rested a whole day and was never retried, and a retry that failed left no record, so it ran again at every look.
