# lane

```bash
outcome-factory lane <id> <live|off>
```

Sets one lane's mode in the config. `live` runs work, `off` stops the lane. A build that runs there stops and keeps its commits, also one that was about to merge.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
