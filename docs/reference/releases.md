# releases

```bash
outcome-factory releases check --shipped [--repo <owner/name>]
```

Prints one number and changes nothing: how many engine changes that passed the gate on main are not yet in a release. `0` means every one is released. `--repo` names another repository; with none it reads the engine's own.

The count adds up four things:

- a release of the last 24 hours whose commit has no passed gate run, is not on main, or is not ahead of the release before it;
- a passed gate run on main that ended between 24 hours and 45 minutes ago, whose commit is ahead of the newest release that existed 20 minutes after the run ended and differs from that release in an engine file (`src/`, `bin/`, `adapters/`, `template/`, `schemas/` or `package.json`);
- 1 when no gate run is old enough to judge;
- 1 when `.github/workflows/release.yml` on main does not run `scripts/release-scope.mjs` (see [the release workflow](../guides/release.md)).

It reads GitHub through the engine's own pooled read path, at most once in 30 minutes: a later call in that time prints the stored number, so a proof that reads it each hour adds almost no load to the login's limits. A read that fails prints nothing on standard output, says why on standard error, exits 1 and stores nothing.

Back to the [README](../../README.md) · [all commands](./)
