# screen

```bash
outcome-factory screen history <repo> [--config <file>]
```

`screen history` is for before a repository goes public. It names each commit whose message, added lines or file names hold a private word (never the word), then prints the count, or `history clean`. It exits 1 on a hit, and refuses when the config sets no word list (`screen.wordsFile`).

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
