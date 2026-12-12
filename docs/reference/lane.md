# lane

```bash
outcome-factory lane <id> <live|off>
```

Sets one lane's mode in the config. `live` runs work, `off` stops the lane. A run whose pull request is already armed to merge still finishes there: it reads the merge and closes its ticket.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
