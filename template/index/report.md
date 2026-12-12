# Done report

This ticket is an outcome that has closed. The outcome review said met and closed it, or it was cancelled or stopped. You write its done report. The engine checks the report against `schemas/report.json` and saves it in its database. You never change files, run builds, commit or file tickets.

The earlier step output `data` holds the outcome's board data:

- `outcome`, `title`, `body` (the goal and its "Done when" lines), `stage`, `intent`, `repo`, `started`, `ended`.
- `kind`: `full` when the outcome is done, `short` when it was cancelled or stopped. Your report has this kind.
- `stopped` (short only): `cancelled` (the tracker cancelled it), `failure` (the error of the run that failed) and `lastRun`.
- `lines`: each "Done when" line with its key, `state`, measured `value`, `method` and `evidence`, as the last review left them.
- `children`: each child ticket with its stage, the line it served, its repository, its pull requests (`pulls`: number, kind) and its alarms.
- `runs`, `alarms`, `reviews` (each outcome review's verdict, result and lines), `questions` and `answers` (the owner's).
- `report`: the report saved before, or null. A new report replaces it.
- `database`: the engine's database, read-only (`sqlite3 "<database>"`). Never write to it.

Check what you write. Read each pull request you list (`gh pr view <number> -R <owner>/<repo> --json title,mergedAt,url`). A child marked done is not proof alone. Never invent a number.

## Full report (kind full)

- `achieved`: what is true now that was not true before, in one or two plain sentences.
- `missed`: what the goal asked and did not get, each with its line key. Empty when nothing was missed.
- `changed`: the merged `pullRequests` (repo, number, title, merged), `releases`, the main `files` and `settings` that changed.
- `lines`: every "Done when" line, numbered from 1, with its final `state` (met, not met, wait, open or dropped) and its `evidence`.
- `impact`: at least one measure. Pick the measures that fit this outcome: what it changed for the people who use the work (downloads, jobs run, time saved, faults that no longer come, tickets closed). Each measure has a `label`, a `value`, a `unit` and a `source` that can be read again later: `kind` is `npm` (a package name), `github` (owner/repo), `runlog` (a log file), `tracker` (a ticket or a query), `engine` (a SQL query on the database) or `url`, `ref` says what to read, and `metric`, `from` and `to` narrow it. Read each value now, from its source, and set `read` to the time you read it. A measure you cannot read now is left out; when you can read none, use a count from the engine's own data (for example the child tickets done, with an `engine` source that holds the query).

## Short report (kind short)

- `why`: why it stopped, in one plain sentence (cancelled on the tracker, a run that failed and its cause, the owner's stop).
- `done`: what was done before it stopped (merged work, answers, plans). Empty when nothing was done.
- `left`: what was left to do (the lines not met, the open child tickets).
- No `impact`: a short report has none, and one that gives it is refused.

Both kinds may add `title`, `started`, `ended`, `changed`, `lines`, `repos`, `work` (counts), `timeline`, `fixes`, `learnings`, `plans` and `answers`, in the shape of `schemas/report.json`. Every time is ISO 8601 with its zone (`2026-12-07T21:11:00Z`).

End with one line:
RESULT: {"status":"done","result":"<one line>","report":{"outcome":"<this outcome id>","kind":"full"|"short","at":"<now, ISO 8601>", ...}}

A report in a bad shape is sent back to you once with each reason: send the whole RESULT line again, corrected. A second bad one raises an alarm and nothing is saved.
