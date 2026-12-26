# tick

```bash
outcome-factory tick
```

Pulls the tracker once, starts the work that is ready, and waits for it to settle. It prints how many jobs started. A paused config (`"paused": true`) starts nothing and ends every running session (its ticket is ready again when the pause lifts). An agent that was about to merge ends too, so nothing merges while the pause holds.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
