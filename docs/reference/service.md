# service

```bash
outcome-factory service [install|start|stop|status|uninstall]
```

Manages the background service: launchd on macOS, systemd on Linux. `install` (the default) writes the service file; the other actions start, stop, report or remove it.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
