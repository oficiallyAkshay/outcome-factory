# update

```bash
outcome-factory update [--check]
outcome-factory version
```

`update` checks the latest GitHub release and installs it with npm when it is newer and this engine is a global npm install. A copy from git says that an update is available; update it with git. When `OF_ENGINE_HOME` is set (an app that manages the engine), the new version unpacks into `<OF_ENGINE_HOME>/<version>` and the `current` link moves to it in one rename, with no npm (see [serve](serve.md)). Such an engine also links the `outcome-factory` command into `~/.local/bin` at each start and after each update, through the `current` link, so the command always runs the current version; a command there that belongs to another program is left as it is and raises the `command` alarm. `--check` only checks. Before the switch the new code must pass the health probe, which includes reading a copy of the work database the config names (see [serve](serve.md)). The live work database must also pass its damage check. A release answer that is not ok (other than a missing release) is a failed check, not "current"; a failed check or install raises the `engine:update` alarm at the third failure in a row, until a later check works. A running `serve` restarts on the new version at its next check, and its running jobs keep running through the restart (see [serve](serve.md)). `version` prints the installed version.

Back to the [README](../../README.md) · [all commands](./)
