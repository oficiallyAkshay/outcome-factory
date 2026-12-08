# Changelog

## Unreleased

- Updates: `serve` installs a newer release and restarts on it at once; running jobs keep running through the restart and nothing runs twice. `update` and `version` commands. The release carries the Mac app download over.
- The local board: with no tracker set, tickets live in the engine's own database. `goal` and `POST /api/goals` type a goal; `init --repo` writes a config that needs only Claude Code and the GitHub CLI.
- The public website in `site/`, deployed by the pages workflow.
- Clone counts (clonometer) and the repository numbers file (footfall).
- README, CONTRIBUTING, AGENTS.md and these docs, written to the readmerlin rules.
- Outcome review: a parent ticket is reviewed once its children settle, and closes, writes the next tickets, or asks.
- An agent CLI that exits non-zero reports its result line, with proof.
- A tracker pull or push that fails (no LINEAR_API_KEY, Linear down) logs one line; the tick still runs, so events posted to `/api/events` still become tickets.

## 0.1.0

- The engine: tracker sync, the work database, lanes, runbooks, workflows, questions, and the HTTP API.

Back to the [README](../README.md)
