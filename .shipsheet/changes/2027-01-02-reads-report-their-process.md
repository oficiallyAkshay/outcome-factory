---
kind: fix
---
The front process now writes a `read` row to window-times for each answered read of a reader route (`stats`, `runs`, `cells`, `questions`, `meters`, `config`, `next`, `lanes`, `tickets`, `tickets/{id}`), and the row names the process that answered in `by` (`reader`, `kept` or `engine`). A failed or given-up read names the process it was asked of too, so no row of these reads has an empty `by`. The front no longer keeps a private list of the routes whose engine answers it counts; one list serves both.
