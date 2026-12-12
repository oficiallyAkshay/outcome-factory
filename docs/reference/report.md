# report

```bash
outcome-factory report <id> [--config <file>]
```

`report` writes the done report of one closed outcome again. The report job reads the outcome's board data, an agent writes the report in the shape of `schemas/report.json`, and the engine checks it and saves it in its database; the new report replaces the old one. An outcome that is done gets a full report with its impact; one that was cancelled or stopped gets a short report (why it stopped, what was done, what was left). The backfill runs it once for each outcome id.

The engine runs the same job by itself each time an outcome closes. A report in a bad shape goes back to the agent once; a second bad one raises an alarm on the outcome, and nothing is saved.

It refuses a ticket that does not exist, and an outcome that is still open; both exit 1.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
