# init

```bash
outcome-factory init [dir] [--repo <path>]... [--team <Linear team key>]
```

Writes a starting config folder: the config file, runbooks, a workflow and index files, copied from `template/`. It does nothing when the folder already holds `outcome-factory.json`.

- The board is local: tickets live in the engine's own database (`adapters.tracker.kind` is `local`). No tracker account is needed.
- `--repo <path>`: a local clone of a GitHub repository. It goes into `adapters.repos` under its folder name, with the GitHub name read from its `origin`. Give `--repo` once per repository.
- Linear is used only when `LINEAR_API_KEY` is set and a team is given, with `--team` or at the question `init` asks then.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
