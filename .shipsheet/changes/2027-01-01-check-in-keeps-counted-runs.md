---
kind: fix
---
A command source may write detail behind its number to the file named by `OF_CHECKIN_DETAIL` (a JSON list, at most 100 entries); the check-in keeps it as `detail`. `slots check --here-only` writes each counted run there (run, job, machine, step, cause), so the proof's check-ins show which runs made the count. Stdout stays the one number.
