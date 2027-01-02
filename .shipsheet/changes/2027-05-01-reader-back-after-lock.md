---
kind: fix
---
A reader that a difference switched off now comes back after a trial that a database lock stopped, because that trial is tried again within minutes. Each switch-off (a failed trial, the owner's off, a call to turn it off) now writes its reason to the trial file, as a difference and a fault already did.
