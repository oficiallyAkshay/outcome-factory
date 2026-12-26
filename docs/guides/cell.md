# The cell

One job receiver for every machine, kept in `cell/`. A Railway cell runs it from one published image. The kernel stays on the machine that holds the state and makes every decision; a cell only runs a job and reports.

## What is in `cell/`

| File | What it is |
| --- | --- |
| `VERSION` | The cell's own number. It goes up when anything in `cell/` changes, and only then. |
| `tools.json` | The one list of tool versions: Node, Claude Code, the headless browser, Rust, gitleaks, the least free disk. For Pool Shark, `poolshark.major` is the major version a Linux cell stays in, and `macPoolshark` is the one commit a Mac installs. |
| `Dockerfile` | Tools only, without Pool Shark. No key, no private name. Public. |
| `receiver/` | The receiver, moved from Pool Shark's job service. Pool Shark stays the part that picks the Claude account; a job runs through `poolshark run`. |

## The version rule

- The `cell-image` workflow builds the image once and publishes it as `outcome-factory-cell:<VERSION>`. A published number is never replaced: a change with the same number fails.
- The engine names the cell version it needs (`burst.railway.image.version`, else `cell/VERSION` of the installed engine). A change outside `cell/` moves no number, so a release of the engine alone makes no cell outdated.
- A cell takes jobs from the engine at its own version and the one after it (`GET /version` answers `{ cell, protocol }`). A cell two behind gets no new job and is replaced once idle, also while its runs only wait.
- Going back is naming the old number in the setting.

## Pool Shark at start

Pool Shark releases several times a day, so the image does not hold it. Each Linux cell installs the latest release when it starts, before it opens its port.

- It takes the latest published release of the major version in `tools.json`. It skips a prerelease, a draft, a tag with no release and any other major version.
- The image names the repository in `CELL_POOLSHARK_REPO`, from the build argument `POOLSHARK_REPO`.
- It reads GitHub's release pages and the releases feed, never `api.github.com`, whose limit is 60 calls an hour for each address. Each download has a time limit of 15 seconds and one more try.
- The package is the release's npm package. Its sha512 must match the one npm publishes, and npm must list its provenance. The cell does not check the provenance signature itself.
- The check is `poolshark --version` and `poolshark self-test`. When the install or the check fails, the cell does the same with the release before it.
- When both fail, `/health` answers 503 with the reasons and the cell takes no job.
- `/health` names the version as `poolshark`. The log names it with the seconds the install took: `Pool Shark <version> installed in <n> s`.
- The copy is in `poolshark-release` under the state folder, which the cell user can write. A restart empties it and installs again.

A Mac does not do this: it installs the pinned commit.

## Checks

At start and before each ticket the receiver checks the tools and their versions, the Claude login, the keys and the free disk. A cell that fails answers 503 with the reasons and takes no job. It is replaced, never repaired.

## Keys

The receiver asks the key source for the keys named in `CELL_KEYS` at the start of every ticket, so a changed key reaches the next ticket with no restart. A key goes into the job's environment only, never into a record, a step line or a log. The source is 1Password Connect when `OP_CONNECT_HOST`, `OP_CONNECT_TOKEN` and `OP_VAULT` are set, else the cell's own variables. One item per key, titled with the key's name; with `OP_ITEM`, that one item holds every key as a field with its name.

## Settings the engine gives a cell

`CELL_TOKEN`, `CELL_REPOS` (a JSON object of repository name to `owner/name`), `CELL_KEYS`, `CELL_REPO_KEYS` (repository name to the key names only its jobs get), `CELL_SLOTS`, `CELL_SPILLPROOF_HASHES` (the private word list as salted hashes; without it a push to a public repository is refused), and the Claude logins (`CELL_CLAUDE_TOKENS`).

## The client

`cell/client.mjs` sends the engine's jobs to a cell. With `burst.railway.image` set the engine uses it for every call about a cell; `burst.cmd` names another command in its place, with the same shape (`run`, `status <id>`, `cancel <id>`, `sheet --host <address>`; the header of `adapters/agent/remote.mjs`). Calls to the other machine still go through `remoteSlots.cmd`. A cell that an upload built also keeps `remoteSlots.cmd` for as long as it lives, so a change of the settings, or back, loses sight of no running job.

- The token is `burst.railway.cellToken`: `{ vault, item, field }` (the vault in `secretVaults`), or `{ keychain: { service, account } }` for the macOS login Keychain. The command gets it as `CELL_TOKEN`, never as an argument. It goes only to a `https://<name>.up.railway.app` address.
- A job is sent once. After a lost answer or a dropped connection the client asks for it by its id.
- It remembers the address of each job under `~/.outcome-factory/cell-jobs/`, so `cancel` needs the id alone.
- The cell holds the private hash list from its start. `CELL_SPILLPROOF_LIST` names a list file to send with each job instead.
- `--at <address> [--keychain <service>:<account>]` before the verb names a fixed machine, such as a Mac on the tailnet. Only there may the address be plain http, on Tailscale's own range or a `.ts.net` name. `repos` lists what the machine takes.
- It takes no `--secret-env`: a step that carries repository secrets is not sent to a cell and runs on the engine machine.

## On a Mac

`node cell/mac.mjs install --root <folder> --config <file>` runs the same receiver as a launchd job, with no Docker. The listed tools are its own copies under the folder; Rust is one of them; Node, git and gh are the Mac's, and a missing or older one is reported, never installed. The Claude login is the Mac's own account pool.

- `update` waits for the running jobs, then changes version. A version that is not healthy in 60 seconds goes back to the last good one.
- `back` returns to the previous version. `back --off` stops the receiver and frees its port, so the job service it replaced can take it again.
- `status` prints one JSON line. The settings file holds no secret: the service token comes from 1Password Connect at each start, and the Connect token from the login Keychain (`keychainService`) or a file only this user can read (`connectTokenFile`).
- `sheet` in the settings (`browser`, `board`, `vault`: true or false) says what this Mac has beside the shared tools, for the engine's placing. `hashList` names the file of the private word list as salted hashes, read at each start; without it a push to a public repository is refused.
