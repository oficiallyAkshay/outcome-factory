---
kind: fix
---
The Spillproof pin mover reads a workflow file's sha again from the pin branch and sends its write once more when GitHub refuses the write for a stale sha. The run output now lists each repository that could not be moved, and the pass goes on with the others.
