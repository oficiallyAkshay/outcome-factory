# open-stream

```bash
outcome-factory open-stream <name> [--stream <id>] [--github <owner[/name]>] [--dir <folder>] [--slots <n>] [--public]
```

Opens a work stream for a new repository in one step. The steps are in [Opening a work stream](ticket-engine.md#opening-a-work-stream). Each step reads what is there first and adds only what is missing, so the command is safe to run twice, and it removes nothing.

| Flag | What it does |
| --- | --- |
| `<name>` | The repository's name. The only thing you give. |
| `--stream <id>` | The work stream's id. The default is the name. |
| `--github <owner[/name]>` | The GitHub owner or the whole name. The default is the owner of the config's GitHub repository. |
| `--dir <folder>` | Where to clone it. The default is the folder that holds the config's other repositories. |
| `--slots <n>` | The lane's slots. The default is 1. |
| `--public` | Make a public repository. It stays off the other machine's list. |

It prints one row for each step, `done`, `already`, `skipped` or `not done`, then one `todo` line for each thing a person or another repository must still do. A `not done` row names its reason and the exit code is 1: fix the cause and run the same command again.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)

With `--public`, the repository is made private first, Spillproof audits its first commit, and only a clean audit switches it to public (the `public` row). A find, or an audit that cannot run, leaves it private and the row says what to do. With `spillproof.enabled` false in the config, it is made public at once.
