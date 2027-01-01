---
kind: fix
---
A press whose page probe or server start throws now ends its start record with a true reason, and the engine closes every open press with an end record when it stops or restarts, so no press is left with a start and no end.
