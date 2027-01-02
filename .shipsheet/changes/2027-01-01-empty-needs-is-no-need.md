---
kind: fix
---
A RESULT line that gives an empty list of needs no longer stops the run with a shape fault: an empty list is read as no need, so the step ends as it said.
