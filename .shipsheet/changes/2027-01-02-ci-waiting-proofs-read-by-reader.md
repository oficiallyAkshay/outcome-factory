---
kind: fix
---
The front's reader now answers the checks of a ticket's pull request, the waiting list and the proofs of a ticket, so the engine's busy thread no longer answers them at 4 or more jobs. The engine keeps its last checks answer in the database for the reader. A new read, `GET /api/tickets/:id/proofs`, gives each line's typed proof. A list read that one reader thread fails is asked of the other list reader before the engine.
