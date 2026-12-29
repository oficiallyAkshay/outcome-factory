# place

```bash
outcome-factory place <id> [--config <file>]
outcome-factory place --lifted --json [--config <file>]
```

`place` places each waiting run of a ticket anew. The run forgets every place that refused it, so the next start tries the other Mac, then Railway, then this machine, as for a new run. It refuses a ticket that does not exist and a ticket with no waiting run; both exit 1.

A place that refused a run for a named lack (such as `signed-in-browser`) is offered the run again by itself once that place's report holds the lack. Use `place` when the cause was fixed in a way no report shows.

The engine records each such case once, when the report first holds the lack: the run, its ticket, the machine, the lack, and the times of the refusal and the lift. `place --lifted --json` prints `{"inARow":<n>,"cases":[{"run","ticket","machine","needs","ok"}]}`, newest first. `ok` is true when the run is offered that machine again, and false when the settings still hold the machine back (no slots there). `inARow` counts the newest cases with `ok` true; a case with `ok` false ends the count. A refusal with no named lack writes no case.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
