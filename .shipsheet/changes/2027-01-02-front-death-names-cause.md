---
kind: fix
title: The front process names why it died
sentence: A front process that dies now says its exit cause and last memory, survives a stray fault, and its alarm ends once it stays up.
---
The engine logs each death of the front process with its exit code or signal, its last reported memory and its last survived fault, and the death-loop alarm carries the same words. The front process reports its memory every 5 seconds and survives an uncaught error or a rejected promise instead of ending, so the window's reads do not fall back to the engine for one stray fault. The death-loop alarm ends after the front process has stayed up for 5 minutes.
