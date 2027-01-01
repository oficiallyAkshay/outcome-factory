---
kind: fix
---
The front process now keeps the first 300 tickets of the newest-changed list warm, a few at a time, so the first read of a ticket the window never read before is a copy in memory. It no longer waits for a reader thread that a board pass holds at 4 or more jobs (1,469 ms in the test, now under 100 ms). Tickets past the first 300 are still read by a reader thread, never by the engine's main thread. The load test of 6,400 tickets and 8 jobs answers every read route within 100 ms, and the replay of 5,000 changes shows 0 differences from a full read.
