# update

```bash
outcome-factory update [--check]
outcome-factory version
```

`update` checks the latest GitHub release and installs it with npm when it is newer and this engine is a global npm install. A copy from git says that an update is available; update it with git. `--check` only checks. A running `serve` restarts on the new version at its next check, and its running jobs keep running through the restart (see [serve](serve.md)). `version` prints the installed version.

Back to the [README](../../README.md) · [all commands](./)
