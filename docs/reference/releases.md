# releases

```bash
outcome-factory releases check --shipped [--repo <owner/name>]
outcome-factory releases check --culprits [--repo <owner/name>] [--config <file>]
```

## `--shipped`

Prints one number and changes nothing: how many engine changes that passed the gate on main are not yet in a release. `0` means every one is released. `--repo` names another repository; with none it reads the engine's own.

The count adds up five things:

- a release of the last 24 hours whose commit has no passed gate run, is not on main, or is not ahead of the release before it;
- a passed gate run on main that ended between 24 hours and 45 minutes ago, whose commit is ahead of the newest release that existed 20 minutes after the run ended and differs from that release in an engine file (`src/`, `bin/`, `adapters/`, `template/`, `schemas/` or `package.json`);
- one for each release workflow run of the last 24 hours that ended in failure;
- 1 when no gate run is old enough to judge;
- 1 when `.github/workflows/release.yml` on main does not run `scripts/release-scope.mjs` (see [the release workflow](../guides/release.md)).

It reads GitHub through the engine's own pooled read path, at most once in 30 minutes: a later call in that time prints the stored number, so a proof that reads it each hour adds almost no load to the login's limits. A read that fails prints nothing on standard output, says why on standard error, exits 1 and stores nothing.

## `--culprits`


`releases check --culprits` prints one number: how many failed gate runs of main the culprit workflow (`culprit.yml`) has not answered right. The goal is 0. It changes nothing on GitHub or on the board.

It reads GitHub through the engine's own read path (the lent token of `adapters.github.readToken` when the config has one), at most once in 30 minutes. A call inside that time prints the stored number. `--repo` names the repository; with none, the first repository of the config with a required check is read. A read that fails prints no number and exits 1.

The number is 1 when the repository has no `culprit.yml`, 0 when the workflow exists but no failed gate run is judged (no red main is left unanswered). Otherwise it adds 1 for each judged failed commit that has a wrong or missing answer. A failed commit is judged when its gate run (or its culprit run) started after the workflow's first answer (its oldest successful run), in the last 7 days, and more than 90 minutes ago; at most 30 are judged. A failed commit from before that first answer is not counted, and the command says so on standard error (`not counted: <n> failed main gate run(s) ...`).

The hourly workflow `culprit-heal.yml` keeps the number at 0: it starts a culprit run for each failed gate run of main that has none, runs a failed culprit run again once, and logs a warning with the failed jobs when it fails again.

| An answer counts 0 when | An answer counts 1 when |
| --- | --- |
| the run `culprit of <sha>` succeeded, its job `culprit` has an annotation titled `broken-by`, and it says `did not repeat` or `repaired` (a newer commit of main passed the gate first) | there is no successful run of that name, no job `culprit` or no such annotation |
| it names a commit between the last gate pass before the failure and the failed commit | it is for another commit, or names a commit outside that range |

How the engine writes the answer on the repair ticket is in [What the engine does with tickets](ticket-engine.md).

Back to the [README](../../README.md) · [all commands](./)
