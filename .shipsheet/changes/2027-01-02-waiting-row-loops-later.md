---
kind: fix
---
"Waiting on" takes out a ticket it already names once that ticket comes to wait for the outcome itself. The loop check covered only new answers, so a row could show a wait that nothing can end. Every check of the line now looks again; no agent runs for it.
