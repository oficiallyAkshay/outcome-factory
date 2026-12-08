# lane

```bash
outcome-factory lane <id> <live|plan-only|off> [--force]
```

Sets one lane's mode in the config. `live` runs work, `plan-only` plans without starting jobs, `off` stops the lane.

Going live from another mode goes through the cutover gate, as the API does. The command prints the gate numbers and records the decision. If the gate is not met, the config stays as it is and the command exits with 1. `--force` overrides the gate and is recorded as forced. At boot, a lane that the file sets live, against a held decision, is checked again and stays held unless the gate is met.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
