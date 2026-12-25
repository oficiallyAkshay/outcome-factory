# alarms

```bash
outcome-factory alarms check runner [--config <file>]
outcome-factory alarms check unacted [--config <file>]
outcome-factory alarms check retries [--config <file>]
outcome-factory alarms check messages [--config <file>]
```

`alarms check runner` prints one number: how much of the runner watch is not reading. The goal is 0. It reads the config and the database and changes nothing.

The number adds four parts.

| Part | Adds |
| --- | --- |
| Unread repository | 1 for each repository of `adapters.repos` with a GitHub name whose `CI_RUNNER` variable was not read back in the last 10 minutes. |
| Standing alarm | 1 while the alarm `engine:ci-runner` stands. |
| No repository | 1 when the config holds no repository with a GitHub name. |
| A refused read | 1 while any alarm `engine:refused:runner-watch:<repository>` stands, however many repositories it holds. The guard skips a refused repository, so it also counts as unread above. |

Read back means GitHub answered 200 with the value, or 404 for a variable that is not set (a 304 on the last answer counts too). A call that was skipped, suppressed or refused is not a read. The watch keeps the time of each read in the database. It reads the variable again once the last read is over 5 minutes old, for every repository. A pass that stops because fewer than 500 calls are left leaves its repositories unread, and the command counts them.

A refused alarm clears only when a good answer for that call and target is logged, never because the call was not made again. A refusal raises the alarm as soon as it is logged, for every call kind. Give the permission, then use Try again on the alarm (`POST /api/alarms/:key/retry`) or restart the engine.

`alarms check unacted` prints one number: how much the alarm pass left undone. The goal is 0. It reads the database and changes nothing.

| Part | Adds |
| --- | --- |
| Due, no ticket | 1 for each cause of class `fix` that holds the repeat rule for over 10 minutes with no fix ticket for it. |
| Two open tickets | 1 for each cause with more than one open fix ticket. |
| Near copies | 1 for each group of open fix tickets whose causes differ only by a ticket, pull request, run, count or time. |
| No class | 1 for each standing alarm with no class. |
| Wait without an end | 1 for each standing `wait` alarm with no end time, or over 10 minutes past it. |
| Pass late | 1 when the pass did not run in the last 10 minutes. |
| Never filed | 1 when the pass never filed or joined a fix ticket. |

`alarms check messages` prints one number: how many alarms only you can clear were not told. The goal is 0. It reads the database and changes nothing.

| Part | Adds |
| --- | --- |
| Not told | 1 for each `owner` cause first raised in the last 24 hours and over 5 minutes ago with no alert a phone accepted within 5 minutes of the first raise, or with more than 1 accepted alert. |
| No todo | 1 for each standing `owner` alarm that `GET /api/stats` lists with no `todo`. |
| Fix ticket | 1 for each open fix ticket filed for an `owner` cause. |
| Pass late | 1 when the alert pass did not run in the last 10 minutes. |
| No phone | 1 when no saved phone accepted any alert or test alert in the last 24 hours (also when none is saved). |

A standing alarm last raised over 24 hours before is not counted until it is raised again. The repeat rule: the open episodes of a cause hold 3 raises together, or its rows recovered 3 times in 24 hours together, or a row has stood for 1 hour. A `wait` alarm acts only on the recoveries.

If the database cannot be read, the command prints no number, writes the reason to the error output and exits 1.

## alarms check retries

`alarms check retries` prints one number: how often a refused call was asked again, or went by with no alarm. The goal is 0. It reads the outbound log in the database and changes nothing.

Every timed call goes out through one place (`src/outbound.mjs`). When GitHub or another host refuses it (a 403 with no limit sign, or a 404 for a thing the settings name), the place writes one row: the call's name, its target, the name of the sign-in (never its value), the answer and the time. The first good answer of that call and target after a refusal writes one more. Each time the guard allows a call again, it writes a row with what allowed it: an engine start, a change of the settings or of the sign-in, the engine's own change of the thing named, or Try again. A 404 that a caller reads as an answer, a 401 (a lost sign-in), a limit and a 5xx write no row. A log that cannot be written never stops the call; one line goes to the engine log. Rows older than 7 days are dropped, except the last refusal of a call that is still refused.

The number adds three parts.

| Part | Adds |
| --- | --- |
| Asked again | 1 for each refused answer past the first, for each call, target and sign-in, since the call's last allowed retry or good answer. One attempt may try each sign-in once. A 401 is never counted. |
| No alarm | 1 for each call that is still refused (no good answer since) when no standing alarm names the call and the answer. |
| No planted refusal | 1 when no planted refusal in the last hour was stopped on its second try. A paused engine runs none, so the command then prints at least 1. |

Each time the planted check runs, the engine also settles every call whose last row is a refusal with no standing alarm. A call the guard still holds as refused gets its alarm again, naming the call and the answer. A call that is no longer made (its alarm recovered, or its target left the settings) gets a closing row in the log, and the check counts nothing past it.

Every 30 minutes the engine sends one made-up call, answered 403 with no network, through the live guard twice, and logs whether the second try was stopped. It raises no alarm and sends no alert.

A call that goes around the guard shows here: its second refused answer adds 1, and so does its refusal when no alarm stands.

Back to the [README](../../README.md) · [all commands](./)
