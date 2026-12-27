# doctor

```bash
outcome-factory doctor [--live]
```

Checks the config, the links and the tools, one line each. The `engine faults` line lists the reason of a failed boot and every engine alarm on record. When the agent is Claude Code, `agent cli` and `agent login` come from [claude](claude.md): the CLI is found on any setup, and the login is read from `claude auth status`. `--live` also makes one real call to prove the login works. A check for something you have not set up (a browser, Spillproof) prints `SKIP` and does not fail. An index file the engine ships needs no copy in your config folder, so a fresh `init` passes. It exits 1 when any check fails.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)

The `spillproof` line appears while the setting is on (the default). Spillproof is a separate open-source tool from the same maker: before a job makes a repository public, it audits the exact commit for leaked secrets and private words. The line says whether the program is installed and offers where to get it; doctor installs nothing. To turn it off, set `"spillproof": { "enabled": false }` in the config: the line and every audit then go away. `privateList` names your private list file and `command` names the program (default `spillproof`). With no `privateList`, Spillproof reads the private list it is set up with; when it cannot read one, the switch stops.
