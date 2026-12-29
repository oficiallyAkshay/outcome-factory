# pause and resume

```bash
outcome-factory pause --why "<text>" [--by <name>]
outcome-factory resume
```

`pause` stops every new job start, the same way the settings screen does. It sets `paused` in the config file and keeps one record, `{ way: owner, who, at, why }`, and raises the one owner notice. `--why` is required. `--by` names the author and defaults to the shell user. A pause already on record keeps its first record.

`resume` clears `paused`, removes the owner pause record and clears its notice. Jobs already running are not stopped.

[status](status.md) lists each pause on record with its way, author, time and reason; a pause with no author reads `unknown`.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
