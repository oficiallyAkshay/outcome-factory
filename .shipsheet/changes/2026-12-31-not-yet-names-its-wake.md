---
kind: fix
---
Every not-yet pick of the why step now names its wake (`wait`: what it waits for and in how many minutes), and the engine reads the proof once at that time for every trigger type. A pick with no wake goes back to the agent once and then waits 60 minutes. A line whose "until" date passes is read once at once. A read after a merge or at a named time of a judged-text proof is made even when its evidence did not change. One read answers each wake, also when it misses.
