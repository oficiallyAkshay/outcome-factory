# schema

```bash
outcome-factory schema check <file...> [--schema id]
```

Checks each file against the JSON schemas in `schemas/`. Errors print as path and message, and the command exits 1 when any file fails.

| Flag | What it does |
| --- | --- |
| `--schema` | Force a schema: config, runbook, workflow, lane, ticket, entry or event. Without it, the file's own id decides. |

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
