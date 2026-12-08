# restart

```bash
outcome-factory restart <id> [--config <file>]
```

`restart` sends a stopped ticket back to ready and wakes the controller. It refuses a ticket that is not stopped, and a ticket id that does not exist; both exit 1.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
