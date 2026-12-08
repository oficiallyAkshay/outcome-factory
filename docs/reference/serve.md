# serve

```bash
outcome-factory serve [--every s]
```

Starts the API on 127.0.0.1 (port from the config, 7420 by default) and the controller loop. The loop pulls the tracker every `--every` seconds, and a new event wakes it at once. Lanes, slots, runbooks and pause reload from the config on the next tick; the port and the database need a restart. On SIGTERM or SIGINT, running steps finish or are recorded for resume.

| Flag | What it does |
| --- | --- |
| `--every` | Seconds between tracker pulls. Default 30. |

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
