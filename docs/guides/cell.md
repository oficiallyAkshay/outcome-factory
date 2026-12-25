# The cell

One job receiver for every machine, kept in `cell/`. A Railway cell runs it from one published image. The kernel stays on the machine that holds the state and makes every decision; a cell only runs a job and reports.

## What is in `cell/`

| File | What it is |
| --- | --- |
| `VERSION` | The cell's own number. It goes up when anything in `cell/` changes, and only then. |
| `tools.json` | The one list of tool versions: Node, Claude Code, Pool Shark (one commit), the headless browser, Rust, gitleaks, the least free disk. |
| `Dockerfile` | Tools only. No key, no private name. Public. |
| `receiver/` | The receiver, moved from Pool Shark's job service. Pool Shark stays the part that picks the Claude account; a job runs through `poolshark run`. |

## The version rule

- The `cell-image` workflow builds the image once and publishes it as `outcome-factory-cell:<VERSION>`. A published number is never replaced: a change with the same number fails.
- The engine names the cell version it needs (`burst.railway.image.version`, else `cell/VERSION` of the installed engine). A change outside `cell/` moves no number, so a release of the engine alone makes no cell outdated.
- A cell takes jobs from the engine at its own version and the one after it (`GET /version` answers `{ cell, accepts }`; a job for another number gets 426). A cell two behind takes no new job, gives back the places paused runs keep on it, and is replaced once idle.
- Going back is naming the old number in the setting.

## Checks

At start and before each ticket the receiver checks the tools and their versions, the Claude login, the keys and the free disk. A cell that fails answers 503 with the reasons and takes no job. It is replaced, never repaired.

## Keys

The receiver asks the key source for the keys named in `CELL_KEYS` at the start of every ticket, so a changed key reaches the next ticket with no restart. A key goes into the job's environment only, never into a record, a step line or a log. The source is 1Password Connect when `OP_CONNECT_HOST`, `OP_CONNECT_TOKEN` and `OP_VAULT` are set, else the cell's own variables.

## Settings the engine gives a cell

`CELL_TOKEN`, `CELL_REPOS` (a JSON object of repository name to clone path), `CELL_KEYS`, `CELL_SLOTS`, and the Claude login.
