# start-checks

```bash
outcome-factory start-checks [<records file>]
```

The start check is one optional command that must pass on a machine before a job starts there. It is off by default and names no machine, owner or repository: you set it in your own config.

## Set it

| Place that takes jobs | Setting |
| --- | --- |
| The engine's own steps on this Mac | `adapters.agent.startCheck.command` in the config file |
| The job receiver of a Mac | `startCheck.command` in the receiver's settings file ([cell](../guides/cell.md)) |
| The job receiver of a Railway cell | the variable `CELL_START_CHECK` |

Optional: `adapters.agent.startCheck.machine`, `startCheck.machine` in the receiver's settings and the variable `CELL_MACHINE` name the machine in alarms and records (the host name by default), and `adapters.agent.startCheck.file` moves the records file. Set the same command in each place to cover this Mac, the other Mac and the cells. With no setting, jobs start as before.

## What happens

- The command runs with `sh -c` and has 60 seconds. Exit 0 passes.
- A passing result is kept for 10 minutes on the same machine, so jobs that start together cost one run. A failing result is never kept.
- When the check fails, no job starts on that machine. The ticket is not failed and no try is used: it goes to another machine that passes, or it waits. One alarm, `start-check:<machine>`, names the machine and the reason. It asks the owner nothing. A job receiver does not run the check for its health read, so a failing check does not make the engine replace the cell.

## Records

Each job start appends one line to `start-checks.jsonl` and nothing is ever removed: `at` (time in ms), `machine`, `version` (the scanner version, or null), `passed`, `cached` (a kept result answered it) and, for a refusal, `reason`. The engine's file is beside its database; a receiver keeps its file in its state folder. A job that the other Mac or a Railway cell takes or refuses for its check also adds one line to the engine's file, under that machine's name (`remote: true`).

## The command

`outcome-factory start-checks` prints one number: how many of the newest job starts in a row had a passing check. Give the records file to read a receiver's file; with none it reads the engine's, and prints 0 when that file does not exist yet (no job has started with the check set). It exits with an error when the file cannot be read or a line is not a record.

Back to the [README](../../README.md) · [all commands](./)
