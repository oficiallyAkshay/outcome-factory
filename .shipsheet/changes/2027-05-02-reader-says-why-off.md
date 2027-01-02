---
kind: fix
---
When the reader is off and the engine answers the window's reads, the cause is now readable: `GET /api/window-times` carries a `reader` block (its switch, its newest trial record, its newest switch-offs and a `why` in words), and a start whose trial leaves the reader off with no difference raises the alarm `trial:reader:off` with that reason, which the next start with the reader on clears.
