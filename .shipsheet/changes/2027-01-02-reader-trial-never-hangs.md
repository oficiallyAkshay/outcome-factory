---
kind: fix
---
A reader trial that hangs no longer keeps the reader off for good. The wait while the engine holds back new jobs is now bounded at 10 minutes, and a trial process that runs over 3 hours is ended and recorded as stopped, so it is tried again after the 30-minute rest. A trial process that holds more memory than its limit now collects its garbage first, and only the memory left counts against the limit.
