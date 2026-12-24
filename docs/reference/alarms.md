# alarms

```bash
outcome-factory alarms check runner [--config <file>]
```

`alarms check runner` prints one number: the standing alarms of the runner watch. The goal is 0. It reads the database and changes nothing.

The number adds two parts.

| Part | Adds |
| --- | --- |
| Runner alarms | 1 for each standing alarm `engine:ci-runner` (a failed pass) and each `ci-runner:<repository>` (a job moved to GitHub's runners). |
| A refused read | 1 while any alarm `engine:refused:runner-watch:<repository>` stands. A repository the guard skips is not read, so one refused repository adds 1, not more. |

A refused alarm clears when the read succeeds. Give the permission, then use Try again on the alarm (`POST /api/alarms/:key/retry`) or restart the engine.
