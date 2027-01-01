---
kind: fix
---
A trial that a "database is locked" fault failed no longer takes the passed record from a reader that is on, and no longer switches it off. The check that brings a switched-off reader back now runs every 5 seconds, not every minute, and ends the alarm of any change that is on. A slow read the engine answered now names why the reader did not: no thread up (`reader-no-thread`) or a route with no reader path (`not-routed`), not only `engine`.
