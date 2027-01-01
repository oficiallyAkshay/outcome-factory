---
kind: feature
title: Unmet lines show what they wait on
sentence: Each proof line that is not met now shows what it waits on, with a time when one is known, in every release.
picture: .github/notes/line-waits-on.svg
---
The engine now works out what each proof line that is not met waits on, on every check of the line: code writes what it knows (the open tickets under the line, what the source still counts, the next check), and the proof check's own agent step names the rest (scheduled runs, releases, files) when the line has no answer yet, its facts changed, a named time passed or a named ticket closed. Code keeps only rows that link to a real file, GitHub address or open ticket, and works out each clock time from the schedule the file declares. The rows are kept in the store and served at `GET /api/waiting` (API 0.27.0).
