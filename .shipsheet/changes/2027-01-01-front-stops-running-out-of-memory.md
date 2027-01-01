---
kind: fix
title: The app stops losing its connection on a large board
sentence: On a board with thousands of tickets, the engine could run out of memory and restart again and again, and the app showed "Not answering". It no longer does.
---
Reverts keeping the first 300 tickets warm in the front process. Its ticket reads ran the reader threads past their 256 MB limit on a board of about 11,000 tickets: the front process died 15 times in 11 minutes and did not die once in the 8 minutes after the warming was switched off. A first read of a ticket the window never read waits for a reader thread again.
