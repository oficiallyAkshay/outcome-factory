# The release workflow

Runs on every merge to main that changes the engine. It tags the next version and makes a GitHub release that installed engines pick up. Publishing to npm stays a hand step.

The version is set here, at release, never in a pull request, so two open pull requests never claim the same number. `scripts/next-version.mjs` reads the kind of each pull request merged since the newest release tag: any feature raises the minor and sets the patch to 0 (v0.3.54 to v0.4.0), otherwise the patch goes up (v0.3.55). Pull requests merged in the app repository count too, with no token for this repository to hold: on each merge the app's workflow records the pull request's kind here as a ref, `refs/app-kinds/<merged at>-<number>-<kind>` (merged at as `20261211T031254Z`), with the token it already publishes the page and the app with (Contents write on this repository). The release reads the refs whose time is after the newest release tag.

Each pull request names its kind with one line in its description, `Kind: feature` or `Kind: fix` (the pull request template holds both; keep one). A feature gives an app user or a developer using the public API more power; a fix is a fix or internal work. The `gate` check fails a pull request with no kind, or with both.

Back to the [README](../../README.md) · [all workflows](./)
