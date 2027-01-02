---
kind: fix
---
A pull request that changes only the repo-checks workflow, such as a Spillproof pin move, needs no change file. The file joins the not-shipped list, so the change and gate checks pass for such a pin and the pin mover's pull request can merge by itself.
