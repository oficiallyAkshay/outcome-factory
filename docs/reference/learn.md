# learn

```bash
outcome-factory learn [--config <file>]
```

`learn` runs one learning pass now: it reads the runs finished since the last pass and proposes lessons through the configured agent. It exits 1 when no agent is configured. `serve` runs the same pass on a timer when the config sets `learn.everyHours`.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
