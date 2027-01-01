---
kind: fix
---
A read the reader thread refuses for the request itself (a 400 for a missing ticket name, a 404 for a run or stream that is not there) is now sent as the reader's answer and logged as such. Before, the front took any non-200 as a fault and asked the engine, which took 170 to 2,300 ms under load; these reads showed as answered by the engine.
