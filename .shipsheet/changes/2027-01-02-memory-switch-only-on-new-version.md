---
kind: fix
---
The engine wrote a memory switch mark on every start, so frequent restarts kept `memory --overhead` under 20 hours of readings and the proof of "Factory overhead stays small" could not be read. It now marks only when the version differs from the last mark.
