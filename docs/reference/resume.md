# resume

```bash
outcome-factory resume
```

Lifts the pause that [pause](pause.md) set: it clears `paused` in the config file, removes the owner pause record and clears its notice. Jobs already running are not stopped. A pause of the load guard or of spent accounts ends by itself.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
