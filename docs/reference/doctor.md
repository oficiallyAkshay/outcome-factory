# doctor

```bash
outcome-factory doctor [--live]
```

Checks the config, the links and the tools, one line each. The `engine faults` line lists the reason of a failed boot and every engine alarm on record. When the agent is Claude Code, `agent cli` and `agent login` come from [claude](claude.md): the CLI is found on any setup, and the login is read from `claude auth status`. `--live` also makes one real call to prove the login works. It exits 1 when any check fails.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
