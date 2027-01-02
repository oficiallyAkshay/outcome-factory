---
kind: fix
---
A layout save sent with an `Origin` header (every save a browser page makes) now goes to a reader thread of the front process like any other layout save. It skipped the reader before, so it waited behind a board pass on the engine's thread: 1 to 13.6 s live at 4 or more jobs, and a failed save at 1 s. The save also tries a second reader thread after 350 ms before the engine is asked. The same holds for a ticket-answer save. If no reader confirms the save within 1 s it is refused with 503 and `saveRefused`, and the window puts the old value back.
