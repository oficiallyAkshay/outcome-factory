---
kind: fix
title: Home figures cost less on a busy board
sentence: Home's queue figures are worked out once in 5 seconds, not once for each change of the board.
---
The stream's throughput read keeps the queue forecast for 5 seconds, and the message goes out at most once in 2 seconds. A busy slot gives its `started` time, so a passing minute is no change.
