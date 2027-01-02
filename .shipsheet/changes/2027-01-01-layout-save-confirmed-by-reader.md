---
kind: fix
---
A layout save (`PUT` or `DELETE` on `/api/streams/:id/layout/:kind/:item`) is now confirmed by a reader thread of the front process, on its own database connection, so a board pass that holds the engine's thread for 1 s or more at 4 or more jobs no longer delays it or fails it. The front then tells the engine with the owner-only `POST /api/streams/:id/layout-saved`, which sends the `layout` event. A reader that is down or silent for 600 ms leaves the save to the engine as before.
