# goal

```bash
outcome-factory goal "<text>" [--repo <name>]
```

Types a goal onto the board. The goal becomes a parent ticket `G-<n>` with the `review` job, ready at once.
The first line of the text is its title; the whole text is its body. Say what the goal is and when it is done.

`serve` then runs it: the outcome review writes the build tickets under it (`G-<n>-1`, `G-<n>-2`, ...),
they build and merge, and a second review closes the goal or writes the next round.

`--repo` names a repo from `adapters.repos`. With one repo in the config the goal takes it; with several, name one.
The child tickets take the goal's repo.

The same goal from a front end: `POST /api/goals` with `{ "text": "...", "repo": "...", "proofs": [{ "line": 1, "proof": {...} }] }`.
`proofs` (optional) are typed proofs for the goal's Done-when lines, written on its lines by the engine's one proof writer. A bad
proof, or a `Proof:` row in the text, is refused with its fault (400). See the [API](../api.md).

Back to the [README](../../README.md) · [all commands](./)
