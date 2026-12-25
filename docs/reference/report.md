# report

```bash
outcome-factory report <id> [--preview] [--config <file>]
outcome-factory report missing [--since <date>] [--team <T,...>] [--json]
outcome-factory report backfill [--since <date>] [--team <T,...>] [--json]
```

`report` writes the done report of one closed outcome again. The report job reads the outcome's board data, an agent writes the report in the shape of `schemas/report.json`, and the engine checks it and saves it in its database; the new report replaces the old one. An outcome that is done gets a full report with its impact; one that was cancelled or stopped gets a short report (why it stopped, what was done, what was left). The backfill runs it once for each outcome id.

`report <id> --preview` makes a preview of the report of an outcome that is still open. The same job writes a full report as it stands now; the engine keeps it apart, never as the saved report, and nothing closes or becomes final. Read it with `GET /api/reports/<id>?preview=1`, so a proof can read the report before the outcome closes. A new preview replaces the last one. A closed outcome with `--preview` gets its normal report.

A measure of the report may read a report command of this Mac (source kind `command`). The owner lists the commands in the config as `adapters.reportCommands`: `{ "tool": ["tool-bin", "report"] }` (a name, then the program and its arguments, run without a shell). The measure names the command (`ref`) and the label of one number it prints (`metric`); the engine adds `--since <day>` and `--until <day>` for the measure's window and reads the line `Label: number`, label case aside. With `beforeFrom` and `beforeTo` it reads the same number for an earlier window and shows it as `before`, beside `value`. Each open of the report reads the command again. A command that is not listed, fails or prints no such number leaves its measure out of the open report; the report still saves and opens.

The engine runs the same job by itself each time an outcome closes. A report in a bad shape goes back to the agent once; a second bad one raises an alarm on the outcome, and nothing is saved.

`report missing` is the backfill's check: it lists each outcome that closed at or after `--since` (a date is midnight on this machine; default: every close) in the `--team` boards (a tracker team, or the source of an outcome the engine made; default: all), that has no saved report, or a saved one that fails the current `schemas/report.json` (a report saved before the schema grew stricter, such as an impact source no live reader supports). Each line gives the id, the report kind (full or short), how it closed, when, `invalid` for a saved report that no longer fits (`--json` gives its first reasons), and `queued` when a report is already asked for or being written; the last line gives the count. `report backfill` takes the same list and asks for the report of each one that is not queued, so it is safe to run again: a second run asks for none, and a saved report that fits is never written twice; an invalid one is written again and replaced. An outcome that closed before the engine recorded its close has no close time and is not listed.

It refuses a ticket that does not exist, and an outcome that is still open; both exit 1.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
