# webhooks

```bash
outcome-factory webhooks register [--config <file>]
```

`webhooks register` makes the Linear webhook (with a Linear tracker) and a GitHub webhook for each GitHub repository, so events arrive at once and the tracker pull becomes a slow fallback (`webhooks.fallbackMinutes`, 10 by default). It needs `webhooks.publicUrl`, the public address that reaches this engine. Restart the engine to use the webhooks.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
