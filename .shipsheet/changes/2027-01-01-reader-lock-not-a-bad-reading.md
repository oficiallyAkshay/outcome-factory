---
kind: fix
---
A reader trial step or live reading that meets `database is locked` is no longer counted as a difference from a full read or written as a bad reading. The step is tried again, a lock that stays leaves a lock record the timer retries, and a real difference still switches the reader off.
