---
kind: fix
---
A ticket-answer save (`POST /api/tickets/:id/answer`) is now confirmed by a reader thread of the front process, on its own database connection, so a board pass that holds the engine's thread no longer delays it (7,336 ms live at 7 jobs). The answer is one event the controller reads from the database, so the engine needs no word after it. A reader that is down or silent for 600 ms leaves the save to the engine as before. Any save that takes over 1 second now writes a `slow` window-times row that names what it waited on (`why`: `reader-fell-back` when the reader was tried and failed, `reader-busy` when the reader answered slowly, `engine` when the engine's thread answered).
