# The release workflow

Starts when the `gate` workflow finishes on main, and by hand from the Actions tab. You never bump `package.json` yourself: the workflow picks the next version (below), writes it into the package, tags `v<version>` and makes a GitHub release that installed engines pick up. The release runs no test suite itself: it waits for the gate, whose macOS legs run the whole suite, so a version goes out only after the suite passed on macOS at that commit. A run started by a red or cancelled gate does nothing and does not enter the `release` concurrency group (the group is on the job, after its `if`), so it never takes the place of a waiting release of a green commit. Releases run one at a time.

Which commit is released is decided by `scripts/release-scope.mjs`, which the workflow runs first, on a checkout of the full history and the tags. It reads the newest release tag `v<x.y.z>`, never the parent of one commit, because a newer push to main replaces a waiting gate run and the commit that carries an engine change may never get its own verdict:

- after a gate run, the commit is that run's head commit; on a hand start it is the newest commit on main whose `gate` check passed (not the tip while the tip still waits or is red);
- it is released only when its `gate` check passed, it is ahead of the commit of the newest release tag (a descendant: not the same commit, not an older one), and a path of `RELEASE_PATHS` differs between the two. These are the files under `src/`, `bin/`, `adapters/`, `template/` or `schemas/`, `package.json`, and the release scripts, the workflow itself and the note pictures. A commit that differs from the newest release only in tests or notes is not released;
- with no release tag yet, a commit that passed is released;
- merges that arrive while a gate runs go out together at the next passed run, in one release at the last commit; there is no time window and no setting;
- a second run on a released commit does nothing, and a release that failed part way is made good by the next passed commit, since the scope is read from the newest tag;
- a gate result that cannot be read releases nothing and fails the run with the reason.

`outcome-factory releases check --shipped` prints how many engine changes that passed the gate are not in a release (see [releases](../reference/releases.md)).

Each release carries three files:

- the engine package, `outcome-factory-<version>.tgz`, with a `release.json` inside that tells the installed engine where its updates come from;
- the Mac app's disk image, `OutcomeFactory.dmg`;
- its update feed, `OutcomeFactory.json`.

The Mac app has its own release, tagged `app`. The workflow copies the disk image and the feed from it, so `releases/latest/download/...` and the README download link keep working. When the app workflow publishes a newer app while the release runs, the workflow copies the newer files over too, the disk image before the feed. The latest release then never serves an older app.

The pictures of What's new are files of the `app` release, so they need its tag. On every release, `scripts/app-tag.mjs` checks it: when the release `app` exists and its tag does not, the script creates `refs/tags/app` on the commit being released (never an older commit), and when the release has become a draft, as GitHub can do when a tag is deleted, it publishes the release again as a pre-release after the tag is made. A tag that exists is left where it is, and with no `app` release nothing is written. The script then reads each picture link of the new `notes.json` and `held.json` and prints one `::warning::` for each that does not load, naming its file. A failure in this step is a warning and never stops the release.

Publishing to npm stays a hand step.

The version is set here, at release, never in a pull request, so two open pull requests never claim the same number. Shipsheet (release mode, pinned in `.github/workflows/release.yml`) reads the kind of each pull request merged since the newest release tag: any feature raises the minor and sets the patch to 0 (v0.3.54 to v0.4.0), otherwise the patch goes up (v0.3.55). Pull requests merged in the app repository count too, through the `also` setting of the release step. The old scripts, and the setting that switched back to them, are gone.

Each pull request names its kind with one line in its description, `Kind: feature` or `Kind: fix` (the pull request template holds both; keep one). A feature gives an app user or a developer using the public API more power; a fix is a fix or internal work. The `gate` check fails a pull request with no kind, or with both.

A feature also carries its note, in lines of the same description so the release finds it by pull request: `Title: <2 to 6 words on what the user can now do>`, `Note: <one sentence on what the user can now do>`, `Picture: <a drawn .svg>`, a path committed under `.github/notes/` or a link: the picture the notes feed carries. A `Steps:` line in a description is ignored: a note has no walkthrough. No motion or still is asked for. The `change` job of the gate runs the pinned Shipsheet step (mode check) on the pull request: it reads the lines above, or a change file under `.shipsheet/changes/`, and holds the note and its picture to the rules of Shipsheet and the [release note guide](../design/illustrations.md). The `gate` check fails a feature without them, and a title or note that breaks the checked rules of the [plain-writing guide](../plain-writing.md), such as a title the latest notes feed already holds; a fix needs nothing. A feature only a developer feels says `No note: <why>` in place of them and gets no release note: its only record is the developer text of its change file under `.shipsheet/changes/` (the 1,817 old entries stay in `docs/changes/`). A build agent gives them in its result (`title`, `note` and `picture`, or `noNote`) and the engine writes the lines.

At release, Shipsheet stamps the note of each feature merged since the newest tag with the new version and puts the notes at the top of the release, under that version, above the generated list. It also writes the one notes feed, `notes.json` (shape: `schemas/notes.json`), newest first: the feed of the release before, with the new notes on top. The feed is an asset of each release, so the app and the website read `releases/latest/download/notes.json`. `scripts/release-switch.mjs` carries the held notes of the last release, turns a raw-file picture link into a release asset and packs the feed and its pictures into the npm package. The 51 notes kept from before the switch are pinned by `tests/notes-kept.test.mjs`.

A feature's note waits for its outcome. A feature pull request for a ticket under an outcome holds the line `Outcome: <id>`: the agent adds it, as its landing text says; a ticket with no outcome, or under the standing fix outcome (`filing.alarms.under`), gets none. The code still ships at merge and the version still goes up, but the release holds the note: it is not in the release text or the feed. The release reads the state of each outcome from Linear with the read-only repository secret `LINEAR_API_KEY`. The first release after the outcome is done, a patch release too, announces the note with its picture and stamps it with its own version. Each release carries the held notes to the next one in its `held.json` asset, so a note held past several releases is not lost. When the outcome is cancelled, the release drops the note and names it in a warning. When the state cannot be read (no key, or a failed read), the note stays held and the release warns; the release still publishes. The warnings hold only outcome ids and note titles. App notes are held the same way once the app's recorded note carries its `Outcome:` line.

Back to the [README](../../README.md) · [all workflows](./)

## Before a repository goes public

Spillproof is a separate open-source tool from the same maker. Before a job makes a repository public, it audits the exact commit for leaked secrets and private words, and a find stops the switch with one line that says what to do. It is on by default. To turn it off, set `"spillproof": { "enabled": false }` in the config; off means no check and no reminder. Setup offers it when it is missing and installs nothing.
