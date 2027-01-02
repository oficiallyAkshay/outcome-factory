# The cell

One job receiver for every machine, kept in `cell/`. A Railway cell runs it from one published image. The kernel stays on the machine that holds the state and makes every decision; a cell only runs a job and reports.

## Turn it on

Cells are off until you add them to the settings. You need a Railway account, 1Password with a service account token (`OP_SERVICE_ACCOUNT_TOKEN`) for the engine, and a Claude login.

1. In a Railway project, make one empty service. This is the cell service: the engine gives it the image and starts each cell as a copy of it.
2. Give the service its variables, and the size each cell gets (2 vCPU and 8 GB):
   - `CELL_TOKEN`: a long random value that you make. The engine shows it to each cell.
   - `CELL_CLAUDE_TOKENS`: the value that `claude setup-token` prints. For several logins, put a comma between them.
   - `GH_TOKEN`: a GitHub token that can read and push to your repositories, and open and merge their pull requests. A job lands its own work.
3. Put two values in a 1Password vault: the same `CELL_TOKEN`, and a Railway API token of your account or workspace (a project token does not work).
4. Add this to `adapters` in your `outcome-factory.json`, with your own ids and names:

   ```json
   "agent": {
     "secretVaults": ["Builds"],
     "remoteSlots": { "cmd": ["poolshark"], "slots": 0, "repos": ["my-private-repo"] },
     "burst": {
       "cells": 4,
       "maxCells": 20,
       "endsAt": "2027-06-30T19:00:00-04:00",
       "maxDollarsPerHour": 2.5,
       "railway": {
         "project": "<project id>",
         "environment": "<environment id>",
         "service": "<service id>",
         "image": { "name": "ghcr.io/<owner>/outcome-factory-cell" },
         "token": { "vault": "Builds", "item": "Railway", "field": "token" },
         "cellToken": { "vault": "Builds", "item": "Cell", "field": "token" }
       }
     }
   }
   ```

5. Restart the engine. The next ticket that waits for a slot starts a cell. Settings, Capacity shows the limit under On Railway, and how many cells are up.

What the settings mean:

- `image.name` is the published image. `<owner>` is the GitHub account of this repository, in lowercase. The engine picks the version it needs.
- `remoteSlots.repos` names the repositories whose tickets may go to a cell. The block is needed also with no second machine: with `slots` at 0, no job goes to one and `cmd` runs no job.
- `cells` is how many run at once, and `maxCells` is the most you can set later in Settings, Capacity. Each is 4 when you leave it out, and `cells` over `maxCells` stops the start.
- `endsAt` is when every cell stops. Set it yourself: the engine does not start with a time in the past, and with none it uses Jan 3 2027, 7 PM Eastern.
- `maxDollarsPerHour` stops every cell when one hour costs more (5 when you leave it out), until you run `outcome-factory burst start`. A cell counts as $0.11 an hour, so 20 cells need at least 2.2.

To stop every cell at once, run `outcome-factory burst stop`; `outcome-factory burst start` starts them again. All settings and stop rules are in [burst](../reference/burst.md).

## What is in `cell/`

| File | What it is |
| --- | --- |
| `VERSION` | The cell's own number. It goes up when anything in `cell/` changes, and only then. |
| `tools.json` | The one list of tool versions: Node, Claude Code, the headless browser, Rust, gitleaks, the least free disk. For Pool Shark, `poolshark.major` is the major version a Linux cell stays in, and `macPoolshark` names the major version (and the first release, `min`) a Mac follows: the job service installs the newest release of it and the `poolshark` command of the Mac points at that release, so a new release reaches both with no hand step. A release that fails its start check is not taken and the last good one stays on disk. `spillproof.major` and `macSpillproof` are the same for Spillproof. |
| `Dockerfile` | Tools only, without Pool Shark and Spillproof. No key, no private name. Public. |
| `receiver/` | The receiver, moved from Pool Shark's job service. Pool Shark stays the part that picks the Claude account; a job runs through `poolshark run`. |

## A job that goes on in a session

A job may name an agent session: `session: { id, prompt }` beside `prompt`. The receiver sends `session.prompt` to that session with `poolshark run --resume`. When the session cannot go on, the same job starts a new session with `prompt`. A limit, an outage or a stop is no reason for that: the job ends with it.

The answer holds `session: { id, resumed, why }`: the session the job ran in, whether it is the one the job named, and the reason when it is not. The engine uses it for the working steps of a design run ([parallel design runs](../design/parallel-design-runs.md#one-working-session)). A receiver from before 5.8.0 ignores the field and runs `prompt`.

## The version rule

- The `cell-image` workflow builds the image once and publishes it as `outcome-factory-cell:<VERSION>`. A published number is never replaced: the pull request gate refuses a change to `cell/` that leaves `VERSION` as the base has it, and a merge that finds its number taken publishes `<VERSION>-<commit>`.
- The engine names the cell version it needs (`burst.railway.image.version`, else `cell/VERSION` of the installed engine). A change outside `cell/` moves no number, so a release of the engine alone makes no cell outdated.
- The number has three parts, such as `5.1.0`:

| Part | Goes up when | Example |
| --- | --- | --- |
| First | An engine of the version before could not use the receiver: the job protocol or a setting it needs changed. | A route or a field of a job is gone |
| Second | The receiver can do something new, or a tool moved to a new major version. | A new option of a job |
| Third | A fix, or a small tool update. | A job's leftovers end with it |

- A cell takes jobs while the first part of its version is the wanted one or the one before it. `GET /version` answers `cell` (the first part) and `version` (all three). A cell two behind in the first part gets no new job and is replaced once idle, also while its runs only wait.
- Every cell whose version differs is replaced, and a new version does not wait for work to end. A quarter of the cells at a time take no new job. The job each one has is stopped, its edits are saved and its ticket starts again on another cell.
- While no cell is up on the new version yet, that is one cell only, and only when there is no room for another.
- A repository in `remoteSlots.railwayOnly` is never cut: its cell is replaced when its job ends.
- Images 1 to 5 have a plain number. `5` counts as `5.0.0`.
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

## Configuration repositories

A machine can keep the latest main of private repositories that hold rules and skills, and jobs run them from those files. The image and this repository name none of them: the list is a setting of the machine. With the list unset or empty the feature is off.

The list is a JSON array, one entry for each repository:

```json
[{ "address": "example/rules" }, { "address": "example/skillset", "skills": ["craft/lettering"], "needs": ["design"] }]
```

- `address`: `owner/name`. The copy is the folder `<home>/.outcome-factory/pins/<name>`.
- `skills` (optional): paths in the repository. On a Linux cell each is linked as `~/.claude/skills/<last part of the path>`.
- `needs` (optional): kinds of work that must not run unless this repository is current.
- `pushes` (optional): what every job may push to this repository, besides its own branch in its own repository. `branches` is a list of prefixes that end in `/`: a job may make, move and force such a branch, and never delete it. `notes` is a list of folders: a job may add new `.md` files directly in them to main, and change nothing else there. Example: `"pushes": { "branches": ["lesson/"], "notes": ["notes/inbox"] }`. Without it a job can push nothing there. A receiver older than 5.9.0 cannot read a list with `pushes`, so update the receiver first.

On a Linux cell the list is the variable `CELL_CONFIG_REPOS`. On a Mac it is the setting `configRepos` of `config.json`.

- Each copy is a real folder, has no git remote and is read only. A new commit is fetched beside it and swapped in whole. A download that no one waits for any more is kept beside it and swapped in at a later update.
- A failure is tried once more after 3 seconds. A second failure keeps the older files, and the next update tries again. Nothing is counted.
- A Linux cell runs a small root step for it (`receiver/start.sh` runs `receiver/config-repos.mjs`). The copies are root's, so a job reads them and cannot change them. The step installs them at the start, then updates when the receiver asks over a socket. The receiver asks before a job starts when no other job runs; with jobs running nothing is swapped, and the receiver only checks that main has not moved. A step that is gone or silent counts as a failed update. A skill name a job made itself is set aside under a hidden name.
- A Mac updates in the receiver itself, before each job and every 30 minutes, also while jobs run. It touches only the listed folders. It links no skills.
- A job waits for an update at most 20 seconds from the arrival of its request, the wait for a slot counted (a start that got its slot late still has 3 seconds), because the client gives up after 30. Then a job with no `needs` starts on the files as they are, and a job with `needs` is refused.
- A job sent with `needs` (client flag `--needs design`) is refused with status 503 and code `config-behind` when a listed repository for that need is not current. Every other job runs on the older files.
- `/health` shows `config` as `{ "1": { "commit", "current" } }`, by place in the list, because it needs no token. The sheet shows the same by repository name. A fault here never makes `/health` answer 503.

## Spillproof at start

Spillproof is the leak check that screens a push to a public repository. Each Linux cell clones it with git when it starts, at the same time as the Pool Shark install and before it opens its port.

- It takes the tag of the latest published release, found by the same rules as Pool Shark's. The image names the repository in `CELL_SPILLPROOF_REPO`, from the build argument `SPILLPROOF_REPO`.
- The check runs the push screen itself (`receiver/screen.mjs`) on a made-up repository. A clean change must pass. A made-up secret and a made-up word of a made-up private list must each be reported as a finding. Nothing goes to GitHub.
- When the clone or the check fails, the cell does the same with the release before it, up to 6 releases of the same major version. The log then says which version is used and why each newer one failed. When all fail, `/health` answers 503 with the reasons and the cell takes no job.
- Each step has a time limit: 15 seconds for a page, 60 for the clone, 30 for each program of the check. The receiver waits at most 5 minutes for the answer.
- `/health` names the version as `spillproof`. The log names it with the seconds it took: `Spillproof <version> cloned and checked in <n> s`.

The private list reaches Spillproof in one of two ways. The cell finds out which one a release takes by what it does in the check, not by its number, and the push screen then uses that way.

- **A list command**, `CELL_SPILLPROOF_LIST_COMMAND`, for release 0.3.0 and later. It prints the list, one entry on each line. Spillproof runs it at each check and keeps the words in memory, so no word is in a variable, in the image, on disk or in a log. It normally reads one file of a private repository with the cell's own GitHub token:

  ```sh
  gh api -H 'Accept: application/vnd.github.raw' repos/<owner>/<repository>/contents/<file>
  ```

- **A hash list**, `CELL_SPILLPROOF_HASHES`, for release 0.2.0. Set both during a change: the cell takes the command when it can.

What the cell does with them:

- At start it runs the real command once, with a second try, and logs only how many entries it gives. The command gets the GitHub token and a few plain variables, but no other key of the cell.
- When the command does not answer, the cell uses the hash list and a release that reads one. With no hash list it takes no job, and `/health` says that the command does not answer. No reason and no log line shows the command, because it names a private repository.
- For a release that takes the command, the check also makes sure that it refuses a push when the command fails or prints nothing.
- At each push to a public or unknown repository the screen runs the command first, with a limit of 20 seconds. A command that is missing, fails, is slow or prints no entry refuses the push with that reason.
- With neither setting, a push to a public repository is refused.

A job cannot change the clone:

- The container starts as root for one step (`receiver/start.sh`), which makes the clone in `/opt/spillproof`. That step gets the GitHub token on its input, for one run of the list command as the user `node`, and no other key. The code of Spillproof gets no key there. The receiver and every job run as the user `node`, which can only read it. The code of Spillproof never runs as root.
- The same step writes `/opt/spillproof/result.json`: which program the screen runs, its `PATH` and home folder, and the list command. The screen reads them from that file only. A job's variables, and a settings file of Spillproof that a job writes, change none of them.
- `SPILLPROOF_CLI` names the program for a job that runs it itself. The same clone is at `~/.spillproof/scanner`, so the program is also `~/.spillproof/scanner/bin/spillproof.mjs`.
- The home folder belongs to root and has the sticky bit. A job writes there as before, but it cannot replace `~/.spillproof`.
- The hash list, the hook files and Spillproof's own state still belong to the user a job runs as. A job can also read the list command and run it, because it has the same GitHub token. The hook stops an accident, not a job that skips hooks.

A Mac does not do this: it installs the pinned commit. With a `listCommand` it runs the same check on that copy at each start, to find out which way it takes. What the start settled is then in the state folder, which a job on the Mac can write.

## Checks

At start and before each ticket the receiver checks the tools and their versions, the Claude login, the keys and the free disk. A cell that fails answers 503 with the reasons and takes no job. It is replaced, never repaired.

## Keys

Every job gets every key of the one vault the cell reads. There is no list of key names and no map of which repository or job gets which key.

- The vault is set by `OP_CONNECT_HOST`, `OP_CONNECT_TOKEN` and `OP_VAULT` (1Password Connect). Without all three the cell reads no vault, and a job gets no key.
- The title of an item is the name of its key. A title must be a variable name: capital letters, digits and `_`, not first a digit. The value is the item's `credential` field, else its password. With `OP_ITEM`, each field of that one item whose label is a variable name is a key too.
- An item with another title, such as a login or a GitHub App, is not a key. A name that starts with `CELL_`, `OP_`, `ANTHROPIC_` or `CLAUDE_CODE_OAUTH` is never a key. `GH_TOKEN` and `GITHUB_TOKEN` are never keys: a job uses the cell's own GitHub sign-in. The cell's logins (`CELL_LOGIN_ITEMS`), its GitHub Apps (`CELL_GH_READ_APPS`) and a value that is the cell's own token or the key server's sign-in are never given to a job.
- The receiver reads the vault at the start of every ticket, so a key that is added, changed or taken out reaches the next ticket with no restart.
- A key goes into the job's environment only, never into a record, a step line or a log. Its value is masked in the answer.
- When the vault cannot be read, the job fails with `the keys could not be read:` and the reason. It never runs with no keys.
- The sheet says `vault: true` when the cell is set to read a vault and a read works or the last read worked. Else it says `false`.
- `CELL_KEYS`, `CELL_REPO_KEYS` and `CELL_KEY_ITEMS` are read no more.

## Which repository a job works on

A job gives the address of its repository, `owner/name`. The receiver clones that address from GitHub. The GitHub token of the machine is the only limit.

- `CELL_REPOS` is optional. It maps short names to addresses for a job that gives no address, such as one from an older engine. It does not limit a job that gives one.
- Any other form of address is refused with a 400.
- Clones and build folders are kept by the whole address, so two repositories with one short name share nothing. A clone that an older version kept by short name stays in `clones` under the scratch folder and is not used. On a Mac you can delete that folder once you do not need `back`.
- A job keeps the address it began with. Its record holds the address, also after a restart.
- When the token cannot read the repository, the refusal says so and names it. GitHub gives the same answer for a repository that does not exist. A network fault has other words: the repository could not be cloned, with git's reason.
- With no list, the sheet has no `repos` field and `GET /repos` gives an empty list.

## Calls

A call is a job with no repository: the body has no `repo` and no `branch`.

- `CELL_CALL_SLOTS` is how many calls run at once, counted apart from `CELL_SLOTS`. Not set: calls and jobs with a repository share `CELL_SLOTS`. A value that is not a whole number stops the start.
- With 0 the machine takes no calls. It answers 503 at once with the code `no-calls`, so a caller with a list of machines goes to the next one.
- With `CELL_SLOTS=0` and `CELL_CALL_SLOTS` above 0 the machine takes calls only. A job with a repository gets a 503 with the code `calls-only`. Without `CELL_CALL_SLOTS`, a `CELL_SLOTS` of 0 counts as 1.
- When every slot is taken, a request waits up to 25 seconds. Then it gets a 429, and the caller asks again. Calls and jobs with a repository wait in two lines, each in the order of arrival. Neither line holds the other. A caller that asks again goes to the end of its line.
- `/health` and `/room` give `slots` and `callSlots`, each with `limit` and `inUse`. `callSlots` is `null` when the limit is shared. `room` is about jobs with a repository. On a Mac, `status` gives both limits and `inUse`.
- What a job left running ends with the job: every process that carries the job's own mark in its environment, all it started and its process group. The work of other jobs goes on.
- A call works in an empty folder of its own, which is removed when it ends. It gets every key of the vault and the machine's GitHub token, but no shared build folder.
- On a Mac, the first stop of the job service hands over at once: it frees the port, its running jobs go on with their work folders, and a new service takes new jobs. This holds also when only the process that launched it ends. A second stop stops the running jobs. A Linux cell keeps its port while it drains. The new service counts the jobs the older one still runs, for jobs and for calls, so the two together never pass the limit. A job sent during a stop is told to ask again within 30 seconds, and its client keeps asking for up to 30 minutes.

### Options, answer and waits of a call

`GET /version` says what a receiver can do: `callOptions: ["maxTokens", "textOnly"]` and `waits: true`. An older receiver names neither.

- `maxTokens` (a whole number, 1 or more) goes to `poolshark run` as `--max-tokens`, and `textOnly: true` as `--text-only`. Any other value gets a 400. Pool Shark has its own highest number of tokens: a call over it fails with Pool Shark's words.
- Pool Shark decides what the two do. Version 0.10.6 gives the token limit only to a call that a key pays for. On a Claude login it has no effect, and `--text-only` does not take the program's tools away.
- Pool Shark takes no folder beside `--text-only`. Such a call runs in Pool Shark's own folder for jobs with no folder, not in one of its own.
- A job with a repository does not use the two options. It runs as it does without them.
- The answer of a call holds `model`, `usage` (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) and `cost` in US dollars. What Pool Shark did not report is left out.
- `GET /jobs/<id>?waitMs=<ms>` answers as soon as the job ends, else at the end of that time, at most 20000. A new step does not end the wait. A waiting read holds no slot and ends when its caller hangs up. It works for every job.
- `POST /jobs/<id>/cancel` stops a call.

### Calls from Pool Shark's client

`poolshark run --kind <kind> -- "<prompt>"` with a `remote` setting sends a call. The prompt may be an argument, standard input or both.

| Option | What happens to a call |
| --- | --- |
| `--model`, `--system`, `--timeout`, `--job-id`, `--json` | They work. `--system` goes in front of the prompt. |
| `--cwd`, `--permission-mode`, `--allowed-tools`, `--add-dir`, `--disallowed-tools`, `--deny-settings`, `--env-allow` | The client does not send the call. It runs on the caller's own machine when that has a login with room, else the exit code is 3. |
| `--provider codex` | The same: this receiver does not say that it runs Codex. |
| `--provider openai`, `--credit-only` | Never sent: they use the keys of the caller's machine only. |
| `--timeout` over 120, a kind other than `mechanical` or `judgment` | Refused. |
| `--model` with an id that does not start with a letter or a digit, or is over 64 characters | The receiver refuses it with a 400, and the exit code is 1. |
| `--max-tokens`, `--text-only` | A client that reads `callOptions` sends them. Version 0.10.6 takes them but does not send them. |
| `--caller`, `--batchable`, `--batch-timeout` | Taken, but the client does not send them. |

- The exit code is 0 for an answer, 1 for a failed call, 3 when no machine took it and 5 when the caller was stopped after the send.
- Version 0.10.6 of the client does not read `usage`, `cost` or `waits`:
  - In its `--json` answer, `model_run`, the token counts and the cost are `null`.
  - It asks for the answer every 20 seconds, so a short call ends for its caller up to 20 seconds late.
- With that version, a stop of the caller does not stop the call. It keeps its slot until it ends, or until `poolshark cancel <job-id>`.

## Logins from the key source

`CELL_LOGIN_ITEMS` is an ordered list of names, split by commas, or by spaces when it has no comma. Each names an item of its own, also with `OP_ITEM` set. When it is set, the cell reads each Claude login from the key source at start and hands them to the account switcher in that order. Each name holds one login. `CELL_CLAUDE_TOKENS` and `CELL_ACCOUNT_EXPORT` are then not read. Remove `CELL_LOGIN_ITEMS` and restart the cell to go back to them.

- The order is kept, so a login can be named by its position. The cell never works with fewer logins than the list.
- When a login is missing or cannot be read, `/health` answers 503 with its name and the cell takes no job. It reads again after 2 seconds, then after waits that double up to 60 seconds. The value is never shown.
- When every login is read but the account switcher refuses one, the cell stays unfit and does not try again.
- The logins are read once. A changed login needs a restart.
- The receiver keeps the values in memory only, to mask them. No job gets them in its environment, and every answer and log line masks them.
- `OP_CONNECT_HOST` must then be `https`, or plain `http` on Railway's private network (its internal host names) or `127.0.0.1`.
- A Mac uses its own account pool and does not read this setting.

## GitHub reads with a lent token

Off unless you set it up. A job then reads GitHub with a read token of one of your GitHub Apps, lent by the cell's own Pool Shark, so reads do not spend the hourly limit of `GH_TOKEN`. Writes, pushes and merges stay on `GH_TOKEN`. Each place lends from its own 1Password; no token travels with a job.

1. Make one or more GitHub Apps with read permissions only (Contents, Pull requests, Checks, Actions, Commit statuses, Issues), and install each on the account that owns your repositories.
2. In the vault of the cell's key server, make one item for each App, with the fields `app id` and `private key` (the whole PEM). Add `installation id` when the App is installed on more than one account.
3. Set `CELL_GH_READ_APPS` to `{ "<app name>": "<item title>" }`. An app name is letters, digits and `_`. On a Mac it is `ghReadApps` in the settings, as an object.

It needs the key server (`OP_CONNECT_HOST`, `OP_CONNECT_TOKEN`, `OP_VAULT`).

- The receiver asks `poolshark lend github-reads` and keeps the token in a file of its state folder. A running job's token is asked for again every 5 minutes, so one that ends mid-job is replaced.
- Read by the lent token: `gh api` reads of `repos/...`, GraphQL queries, `gh pr view`, `list`, `checks` and `diff`, and `gh run view` and `list`. A call about `@me` or the viewer, and everything else, uses `GH_TOKEN`.
- A read the lent token does not get (no access, limit reached) is made again with `GH_TOKEN`, and the job's steps say how many and why the last one was. "No pull requests found" is an answer and is not asked again.
- The job's steps say `github read: lent token`, or `github read: GH_TOKEN` with the reason when nothing could be lent. The answer has the same as `githubRead`. The token is masked in both.
- A job is not given the key server's sign-in, and it can read the token file: that token reads only, and ends within an hour. A job runs as the same user as the receiver, so this is not a wall against a job that goes looking. Give these Apps read permissions only.

## Settings the engine gives a cell

`CELL_TOKEN`, `CELL_REPOS` (optional: a JSON object of short name to `owner/name`), `OP_CONNECT_HOST`, `OP_CONNECT_TOKEN` and `OP_VAULT` (the vault of the keys, see [Keys](#keys)), `CELL_SLOTS`, `CELL_CALL_SLOTS` (optional, see [Calls](#calls)), `CELL_SPILLPROOF_LIST_COMMAND` (the command that prints the private word list) and `CELL_SPILLPROOF_HASHES` (the same list as salted hashes; see [Spillproof at start](#spillproof-at-start)), the Claude logins (`CELL_LOGIN_ITEMS` or `CELL_CLAUDE_TOKENS`), and `CELL_GH_READ_APPS` (optional, see [GitHub reads with a lent token](#github-reads-with-a-lent-token)).

## The client

`cell/client.mjs` sends the engine's jobs to a cell. With `burst.railway.image` set the engine uses it for every call about a cell; `burst.cmd` names another command in its place, with the same shape (`run`, `status <id>`, `cancel <id>`, `sheet --host <address>`; the header of `adapters/agent/remote.mjs`). Calls to the other machine still go through `remoteSlots.cmd`. A cell that an upload built also keeps `remoteSlots.cmd` for as long as it lives, so a change of the settings, or back, loses sight of no running job.

- The token is `burst.railway.cellToken`: `{ vault, item, field }` (the vault in `secretVaults`), or `{ keychain: { service, account } }` for the macOS login Keychain. The command gets it as `CELL_TOKEN`, never as an argument. It goes only to a `https://<name>.up.railway.app` address.
- `--address <owner/name>` beside `--repo <short name>` names the repository to clone.
- `--version` prints the cell version. It needs no address, token or network.
- A job is sent once. After a lost answer or a dropped connection the client asks for it by its id.
- It remembers the address of each job under `~/.outcome-factory/cell-jobs/`, so `cancel` needs the id alone.
- `cancel` stops the job and waits until it has ended and its work is on the branch. It then says `saved <commit>` or `nothing to save`. When a push is refused or the edits cannot be committed, it says why and claims no save. A second `cancel`, or `status` after the end, gives the same words, also after a restart of the receiver.
- The receiver holds a cancel for at most 25 seconds. After that the client asks for the status until the job has ended, inside the engine's own wait (60 seconds by default). A job that still runs then is reported as running. An older receiver says nothing of the edits, and the client makes nothing up.
- The cell holds the private hash list from its start. `CELL_SPILLPROOF_LIST` names a list file to send with each job instead.
- `--at <address> [--keychain <service>:<account>]` before the verb names a fixed machine, such as a Mac on the tailnet. Only there may the address be plain http, on Tailscale's own range or a tailnet machine name. `repos` prints the machine's list, which is empty when it has none.
- The engine sends no key with a job: the cell gives it the keys of its vault. `adapters.agent.repoSecrets` is read no more; a settings file that still holds it loads, and the setting is ignored. A step that names its own 1Password items (`secrets` of the step) reads them on the engine machine and runs there. A step the engine machine starts itself gets every key of the vaults in `adapters.agent.secretVaults`, by the same rule as a cell job ([lanes](../reference/lanes.md)).

## On a Mac

`node cell/mac.mjs install --root <folder> --config <file>` runs the same receiver as a launchd job, with no Docker. The listed tools are its own copies under the folder; Rust is one of them; Node, git and gh are the Mac's, and a missing or older one is reported, never installed. The Claude login is the Mac's own account pool.

Every job on the Mac gets every key of the vault `vault`, as on a cell ([Keys](#keys)). `keys`, `repoKeys` and `keyItems` of an older settings file are ignored.

- `update` does not wait for the running jobs. The old receiver frees the port and finishes its own jobs, and the new version takes new jobs at once. A job the old receiver runs is still answered, cancelled and messaged through the new one. A version that is not healthy in 60 seconds goes back to the last good one. An older receiver that cannot step aside takes no new job and finishes its jobs first; then the new version starts.
- `back` returns to the previous version. `back --off` stops the receiver and frees its port, so the job service it replaced can take it again.
- `status` prints one JSON line. The settings file holds no secret: the service token comes from 1Password Connect at each start, and the Connect token from the login Keychain (`keychainService`) or a file only this user can read (`connectTokenFile`).
- `callSlots` in the settings is `CELL_CALL_SLOTS`. `slots` may be 0 only when it is above 0.
- `repos` in the settings is optional, as `CELL_REPOS` is. `toolRepos` only says where the install gets its own tools; no job gets anything from it.
- `sheet` in the settings (`browser`, `board`: true or false) says what this Mac has beside the shared tools, for the engine's placing. `vault` is no flag: the receiver reads the vault and says it. `hashList` names the file of the private word list as salted hashes, read at each start. `listCommand` is `CELL_SPILLPROOF_LIST_COMMAND`. Keep `hashList` while the pinned Spillproof reads hashes only. With neither, a push to a public repository is refused.
- `startCheck` in the settings (`{ "command": "...", "machine": "..." }`) is `CELL_START_CHECK` and `CELL_MACHINE`: a command that must pass on this Mac before each job starts there ([start-checks](../reference/start-check.md)).

## Set up a Mac with the five things

A Mac takes a job that needs the signed-in browser, the board data, the live engine, the desktop app or a long run only when its own sheet says it has that thing. The engine Mac has all five (`src/places.json`, `here`). A second Mac gets four of them by the steps below, and you check each with the command beside it. The browser is not one of these steps: no one signs in on the second Mac, and nothing is copied or checked by hand. Put `browser` in the settings (step 1): the job service installs the browser code with each install and update, and at its start it makes the first cookie import and the first routine check itself, then repeats the check each hour. Until then the sheet's `lacks` names the first thing that is missing. Its receiver reads the owner's own Chrome there (set `browser` in the settings, as `adapters.agent.browser`), and its sheet reports `browser` only when Chrome for Testing is there, the last cookie import worked with no keychain prompt and the last routine check passed (docs/reference/browser.md, "The other Mac"). Do the steps in order; each takes a few minutes.

You do not need a shell on that Mac. When SSH to it is refused, send it the files with Taildrop and run each step as a job through its own receiver: `node cell/client.mjs --at http://<its address>:8790 --keychain <service>:<account> run --kind judgment --repo <name> --address <owner/name> --branch <your branch> --timeout 30 --permission-mode bypassPermissions` with the steps on stdin. The job runs as the Mac's own user in a fresh checkout and prints what each command gave. Push the branch first: the job clones it.

1. **The receiver.** Run `node cell/mac.mjs install --root <folder> --config <file>`, then `node cell/mac.mjs status --root <folder>`. It must print one JSON line with `"healthy":true`. The settings file is `<folder>/config.json`; a later `update` takes only `--root`. A receiver older than pull request 1701 gives a sheet with no `engine` and no `app` field: run `node cell/mac.mjs update --root <folder>` from a current checkout and ask for the sheet again.
2. **The board data.** The Mac needs `<board folder>/state/work.db` (default `~/.outcome-factory/board`) that it can read, and nothing else of the folder. On the engine Mac the newest file `state/work.db.snapshots/*.db.gz` is a consistent copy of about 200 MB; the live `work.db` is about 2 GB and changes while it is copied. Send it with `cat <snapshot> | /Applications/Tailscale.app/Contents/MacOS/Tailscale file cp --name work.db.gz - <machine name>:` (the Tailscale app cannot read a file path, so a path gives "runs in a macOS sandbox"; the pipe works). On the other Mac run `tailscale file get ~/Downloads`, then `mkdir -p <board folder>/state` and `(umask 077; gunzip -c ~/Downloads/work.db.gz > <board folder>/state/work.db)`. Another folder that is already in `<board folder>` stays as it is. Check: `ls <board folder>/state/work.db` lists the file and `sqlite3 <board folder>/state/work.db 'select count(*) from sqlite_master'` prints a number.
3. **The live engine.** The Mac must reach the engine's own address, never a copy. The engine listens on `127.0.0.1` only, and it answers a request that comes through a proxy only when `Tailscale-User-Login` names a login of `proxy.logins` and its `Host` is the host of `proxy.origin` ([the proxy](../api.md#private-network-proxy)). A plain `tailscale serve --tcp` forward gets `403 login not allowed`, and a Funnel port is public: use neither. The origin must be an https address (the config refuses `http://`, and an engine that boots with such a file does not start), so the Mac needs an https Serve port with no Funnel: 443, 8443 or 10000. A Mac whose three ports all carry a Funnel has none free: the owner turns one Funnel off first (`tailscale funnel --https=<port> off`), or moves that service. Then run `tailscale serve --bg --https=<port> http://127.0.0.1:<engine port>`, set `"proxy": { "logins": ["<the tailnet login of the other Mac>"], "origin": "https://<engine machine name>:<port>" }` in the engine's own settings (a boot key), check the file loads, and restart the engine. A build session may not make this change, so the owner does it once. Then put `"engine": { "address": "https://<engine machine name>:<port>", "token": "<engine token>" }` in `<folder>/config.json` of the other Mac, the token read from `~/.outcome-factory/engine.json` on the engine Mac and sent over Taildrop, never typed into a repository, and run `node cell/mac.mjs update --root <folder>`. Keep that file readable by its own user only (`chmod 600`). Check: `curl -s <engine address>/api/cells` with `Authorization: Bearer <token>` answers with `keptHere`. A job there is told to retry a read for 5 minutes while the engine restarts.
4. **The desktop app.** Install `Outcome Factory.app` in `/Applications`: `gh release download -R <owner>/outcome-factory --pattern OutcomeFactory.dmg -D <new empty folder>`, `hdiutil attach -nobrowse -readonly <dmg>`, `ditto "/Volumes/<volume>/Outcome Factory.app" "/Applications/Outcome Factory.app"`, `hdiutil detach <volume>`. Do not start it. Check: `ls "/Applications/Outcome Factory.app/Contents/Info.plist"` lists the file. The app updates itself when it first runs, so its version may be older than the release.
5. **Long runs.** The Mac must not sleep and the settings must set no time limit (`remoteSlots.timeoutMin` set to null). Check: `pmset -g | grep SleepDisabled` prints `1`. To set it once, run `sudo pmset -a disablesleep 1`; a Mac that already prints `1` needs nothing.

The Mac's receiver makes these same checks itself each time it is asked for its sheet, and a flag in `sheet` no longer stands for a check: the browser counts when Chrome for Testing is there, the last cookie import worked with no keychain prompt and the last routine check passed (`src/browser-ready.mjs`), the board when `<board folder>/state/work.db` is readable (`boardDir` in the settings, default `~/.outcome-factory/board`), the engine when `engine.address` answers `/api/cells` with `keptHere` (`engine.token` is the bearer token), the app when the `Info.plist` exists, and a long run when sleep is disabled and `sheet.minutes` is unset (the sheet then gives `minutes` null). A check that fails sends false and its reason in `lacks`. A job on a Mac that can read the board copy gets its file in `$OF_BOARD_COPY`. An engine that does not answer may only be restarting, so the engine does not read that as a lack at once: it asks again each minute and keeps the last word of the Mac for up to an hour. Set `remoteSlots.timeoutMin` to null in the engine settings (the engine then reads it as no limit and keeps the null); left unset, it is 120 and the engine caps the sheet's `minutes` at 120, so the sheet of that Mac reads 120 though its long-run check passed.

A stale sheet of the other Mac (build `dev`, or older than the engine's cell version) needs no one at first: the engine sends its receiver an update job from current main and asks for the sheet again. When it cannot, or the next sheet is still stale, it raises one alarm with these commands and each thing the sheet lacks, and sends the update job again each hour until the sheet is current.

Last, ask the Mac for its own sheet: `node cell/client.mjs --at <address> --keychain <service>:<account> sheet`. A Mac with the four steps done prints `"board":true`, `"engine":true`, `"app":true`, `"minutes":null` and `"os":"mac"`, and `"browser":true` once its browser copy is there. The engine Mac's own sheet reads `{"os":"mac","minutes":null,"browser":true,"board":true,"engine":true,"app":true}`: `minutes` null is no time limit. A thing the sheet lacks shows on a waiting ticket's card as `it lacks <thing>`; run its step again and check once more.

## The key server for Railway cells

`cell/connect/` builds 1Password Connect as one service. Its two programs share one data folder, and two Railway services cannot share one. Deploy it in the project of the cells with `railway up cell/connect`, and set `OP_SESSION` (the credentials file in base64) and `PORT=8080`. Give it no public address: the cells reach it by its private Railway name on port 8080. It keeps nothing on disk and reads the vault again at each start. The cells hold only its address, a token that reads one vault, and the names of the items.

## Read 1Password through Connect

Set `adapters.agent.connect` to `{ "host": "<Connect address>", "tokenFile": "<path of the token file>" }` and the engine reads every 1Password item through Connect's HTTP API: one field, one item and a whole vault. It never starts `op`, also when Connect fails: a failure is a short wait and one alarm that names Connect. The token is read from the file at each read, never from the settings, and no step gets it. The direct read limit does not hold a read through Connect. With the setting not set, the engine reads with `op` and its service account token as before.
