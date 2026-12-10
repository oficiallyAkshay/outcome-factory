# screen

```bash
outcome-factory screen history <repo> [--config <file>]
```

`screen history` is for before a repository goes public. It names each commit whose message, added lines or file names hold a private word (never the word), then prints the count, or `history clean`. It exits 1 on a hit, and refuses when the config sets no word list (`screen.wordsFile`).

The screen also reads what an agent run pushes by itself. A run may push its own ticket branch and `review/<ticket>` branches its ticket names, never the default branch. A pre-push hook, set only in the environment of that agent session, runs the screen; a stop refuses the push and prints the reason. A new web address is not read in XML namespaces, document types or the bytes of binary files.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
