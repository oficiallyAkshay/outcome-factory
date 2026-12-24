# alarms

```bash
outcome-factory alarms check runner [--config <file>]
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

If the database cannot be read, the command prints no number, writes the reason to the error output and exits 1.

## alarms check unacted

```bash
outcome-factory alarms check unacted [--config <file>]
```

Prints one number: how many standing alarms of the class `fix` were raised 3 times or more in this episode and had no action. The goal is 0. It reads the database and changes nothing.

Each tick the engine files one fix ticket for such an alarm through the fix index, under the outcome of `filing.alarms`, and marks the alarm acted. The engine files no second ticket for the key while the first is open. An alarm of the class `owner` or `wait` is never counted. With no open outcome under `filing.alarms`, nothing is filed and the alarm stays in the count. A new episode starts the count again.

If the database cannot be read, the command prints no number, writes the reason to the error output and exits 1.

Back to the [README](../../README.md) · [all commands](./)
