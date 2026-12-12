# The release workflow

Runs on every merge to main that changes the engine: a file under `src/`, `bin/`, `adapters/`, `template/` or `schemas/`, or `package.json`, `scripts/next-version.mjs`, `scripts/pr-kind.mjs` or the workflow itself. You can also start it by hand from the Actions tab. You never bump `package.json` yourself: the workflow picks the next version (below), writes it into the package, runs the tests, tags `v<version>` and makes a GitHub release that installed engines pick up. A re-run on a commit that already has a tag does nothing.

Each release carries three files:

- the engine package, `outcome-factory-<version>.tgz`, with a `release.json` inside that tells the installed engine where its updates come from;
- the Mac app's disk image, `OutcomeFactory.dmg`;
- its update feed, `OutcomeFactory.json`.

The Mac app has its own release, tagged `app`. The workflow copies the disk image and the feed from it, so `releases/latest/download/...` and the README download link keep working. When the app workflow publishes a newer app while the release runs, the workflow copies the newer files over too, the disk image before the feed. The latest release then never serves an older app.

Publishing to npm stays a hand step.

The version is set here, at release, never in a pull request, so two open pull requests never claim the same number. `scripts/next-version.mjs` reads the kind of each pull request merged since the newest release tag: any feature raises the minor and sets the patch to 0 (v0.3.54 to v0.4.0), otherwise the patch goes up (v0.3.55). Pull requests merged in the app repository count too, with no token for this repository to hold: on each merge the app's workflow records the pull request's kind here as a ref, `refs/app-kinds/<merged at>-<number>-<kind>` (merged at as `20261211T031254Z`), with the token it already publishes the page and the app with (Contents write on this repository). The release reads the refs whose time is after the newest release tag. The app's `record` workflow writes them (its `scripts/record-merge.mjs`); a pull request a release missed is recorded again by a hand run of that workflow with its number, and its refs then carry the time of that run.

Each pull request names its kind with one line in its description, `Kind: feature` or `Kind: fix` (the pull request template holds both; keep one). A feature gives an app user or a developer using the public API more power; a fix is a fix or internal work. The `gate` check fails a pull request with no kind, or with both.

A feature also carries its note, in lines of the same description so the release finds it by pull request: `Note: <the new power, in one line>` and `Motion: <a .gif, .mp4, .webm or .mov of it working>`, a path committed under `.github/notes/` or a link. When the motion cannot be made, `Still: <a .png, .jpg or .webp>` and `Motion failed: <the reason>` take its place. The `gate` check fails a feature without them; a fix needs nothing. A build agent gives them in its result (`note`, `motion`, or `still` and `motionFailed`) and the engine writes the lines.

At release, `scripts/release-notes.mjs` stamps the note of each feature merged since the newest tag with the new version and puts the notes at the top of the release, under that version, above the generated list. It also writes the one notes feed, `notes.json` (shape: `schemas/notes.json`), newest first: the feed of the release before, with the new notes on top. The feed is an asset of each release, so the app and the website read `releases/latest/download/notes.json`. Each entry holds the version, the date, the line, the audience (`app` for an app pull request, `developer` for one here, unless the description has a line `Audience: app` or `Audience: developer`) and its media: a motion, a still, or none. A motion or still committed in the pull request is uploaded as an asset of the release, and the entry links that asset. A patch release adds nothing to the feed. The app repository is private, so on each merged feature its workflow records the note here as an annotated tag, the ref `refs/app-notes/<merged at>-<number>`, whose message holds the same lines (its motion as a link).

Back to the [README](../../README.md) · [all workflows](./)
