# install

```bash
outcome-factory install <git url or folder> [--dir d] [--no-service]
```

Sets up a config repository you already have: clones it (or uses the folder), checks each link and tool it needs, writes the service file, then runs `doctor`. Each check prints PASS or FAIL with a fix. It exits 1 when any check fails.

| Flag | What it does |
| --- | --- |
| `--dir` | Where to clone the repository. |
| `--no-service` | Skip the service file. |

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
