# workflow

```bash
outcome-factory workflow plan <id> [--param k=v] [--json]
```

A dry run of a workflow: prints its tree and the tickets it would file, with the parameters filled in. Nothing is filed.

| Flag | What it does |
| --- | --- |
| `--param` | A parameter as key=value. Repeat it for more. |
| `--json` | Print the plan as JSON. |

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
