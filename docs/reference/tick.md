# tick

```bash
outcome-factory tick
```

Pulls the tracker once, starts the work that is ready, and waits for it to settle. It prints how many jobs started. A paused config (`"paused": true`) starts nothing, ends every running session (its ticket is ready again when the pause lifts) and turns off every armed auto-merge; the merge is armed again when its run resumes.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
