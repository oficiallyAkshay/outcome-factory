# The clonometer workflow

Runs every hour and by hand. It reads the repository's clone traffic and writes the counts to the `badges` branch. It needs the `TRAFFIC_TOKEN` secret: a fine-grained token for this repository only, with Administration read and Contents write. The action is pinned to the commit of its release tag.

Back to the [README](../../README.md) · [all workflows](./)
