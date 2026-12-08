# lessons

```bash
outcome-factory lessons import <folder> [--scope all|repo:<name>|board:<name>] [--config <file>]
```

`lessons import` reads the markdown lesson files in a folder into the lesson store. A lesson already there is not added again. It prints how many lessons it found and how many are new. `--scope` sets where the lessons apply (default `all`).

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
