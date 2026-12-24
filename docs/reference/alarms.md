# alarms

```bash
outcome-factory alarms check runner|unacted [--config <file>]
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

A refused alarm clears when the read succeeds. Give the permission, then use Try again on the alarm (`POST /api/alarms/:key/retry`) or restart the engine.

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

A standing alarm last raised over 24 hours before is not counted until it is raised again. The repeat rule: the open episodes of a cause hold 3 raises together, or its rows recovered 3 times in 24 hours together, or a row has stood for 1 hour. A `wait` alarm acts only on the recoveries.

If the database cannot be read, the command prints no number, writes the reason to the error output and exits 1.

Back to the [README](../../README.md) · [all commands](./)
