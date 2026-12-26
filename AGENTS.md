# Agents

Outcome Factory is a Node 22.13 engine with no dependencies. Goals come in as tracker tickets; runbooks and workflows run them until each goal is met.

- Read [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md) first: how the pieces fit, the order of work, the workflows.
- Commands: one page each under [docs/reference](docs/reference/).
- Workflows: one guide each under [docs/guides](docs/guides/).
- HTTP API: [docs/api.md](docs/api.md) and [docs/openapi.json](docs/openapi.json).
- Filing tickets: read [docs/filing.md](docs/filing.md) before creating or editing any. A change to how the engine reads or files tickets updates that page.
- Changes: [docs/changelog.md](docs/changelog.md). A new entry is its own file in [docs/changes](docs/changes/README.md), never a line in the changelog, so two pull requests never conflict on it.
- Writing: [docs/plain-writing.md](docs/plain-writing.md). The gate checks a pull request's note against it.

Before a pull request:

1. Run no test suite on your machine. You may run the one test file you are writing. CI runs everything.
2. `PR_BODY="<the pull request body>" npm run prepush` passes: the leak scan, the body's `Kind:` line and note, and whether each changed code file parses. It takes seconds and runs no test. Install it as the pre-push hook once: `git config core.hooksPath scripts/hooks`.
3. The `gate` check is green before merge. A pull request then merges at once: it is not tested again because main moved, and a red main does not hold it.

Code lives in `src/`, `bin/` and `adapters/`. Tests are in `tests/`. The website is `site/`.
