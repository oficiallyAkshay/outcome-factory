# Outcome Factory config

This folder is a config repository for Outcome Factory. Keep it in git. The engine ships no runbooks of its own:
it reads them from here.

```
outcome-factory install <git url or folder>   # clone, link dotfiles, check tools, write the service
outcome-factory doctor                         # check this machine; each line says PASS or FAIL and the fix
```

`install` clones a git url to `~/.outcome-factory/config` (or `--dir`), or uses a folder where it is.
Run it again to pull the newest config. Add `--no-service` to skip the service file.

## Files

| Path | What it holds |
| --- | --- |
| `outcome-factory.json` | The settings. Every field is below. |
| `runbooks/*.json` | One runbook per job kind: the steps that make a ticket's goal true. |
| `workflows/*.json` | A workflow: a runbook made of other runbooks, run in order. |
| `index/*.md` | The index file an agent step starts from: what to read and what to do. |
| `dotfiles/` | Files that `install` links into the home folder. |
| `tools.json` | The tools this config needs. `install` checks each one. |

## `outcome-factory.json`

| Field | Default | Meaning |
| --- | --- | --- |
| `paused` | `false` | When true, the engine reads and serves but starts no job. |
| `slots` | `2` | How many jobs run at the same time, over all lanes. |
| `port` | `7420` | The port of the API and the web view, on 127.0.0.1 only. |
| `db` | `state/work.db` | The SQLite file, relative to this folder. Keep `state/` out of git. |
| `web` | `null` | A folder of web files to serve, or `null` for none. |
| `runbooks` | `runbooks` | The folder of runbooks. |
| `workflows` | `workflows` | The folder of workflows. |
| `lanes` | | The lanes. A ticket goes to one lane; each lane gets a share of the slots. See below. |
| `adapters` | | How the engine reaches the outside. See below. |
| `dotfiles` | `{}` | `{ "<file here>": "<place in the home folder>" }`. `~/` means the home folder. A file already at the place is kept as `<place>.bak`. |
| `tools` | none | The file that lists the tools, usually `tools.json`. |

### A lane

| Field | Meaning |
| --- | --- |
| `id` | The lane name. |
| `outcomes` | Only tickets of these outcomes come here. Empty or left out: any outcome. |
| `jobs` | Only tickets of these job kinds come here. Empty or left out: any job. A job kind is a runbook id. |
| `min` | Slots this lane keeps when it has work. |
| `max` | The most slots this lane takes. |
| `rank` | Higher rank gets free slots first. |

A lane that names a job or an outcome wins over a catch-all lane. The template has one lane per job kind
(`builds`, `reviews`, `audits`, `ships`) and a catch-all `main` lane.

An outcome is a parent ticket. On the local board (`"tracker": { "kind": "local" }`, the default) a typed goal
(`outcome-factory goal "..."`) is one. With Linear, `parentJob: "review"` gives a parent the same job. A parent runs the `review` runbook:
its open child tickets hold it, and once they all settle the review checks its "Done when" lines. It then
closes the outcome, writes the next tickets under it (with their blockers), or asks one question on it.
Each review is one run, so an outcome measured by a number keeps writing rounds until the number is reached.
A child ticket can itself be an outcome: a goal of goals is the same review, one level up.

### `adapters`

| Field | Meaning |
| --- | --- |
| `tracker.kind` | The board. `local` (the default, also when `tracker` is left out): tickets live in the work database. Or `linear`. |
| `tracker.team` | Linear only: the team key, or a list of keys. One install then reads every listed team. |
| `tracker.teamRepos` | Linear only: `{ "<team key>": "<repo name>" }`, the repository a ticket with no `repo:` label lands in. |
| `tracker.skipTitles` | Linear only: title patterns (regular expressions) never built, such as a board's own closing tickets. |
| `tracker.outcomes` | Linear only: the outcome ids this install works. When set, only those outcomes and their child tickets are read. |
| `tracker.apiKey` | Linear only. Leave it out. The key comes from the platform secret store, else from `LINEAR_API_KEY` in the environment. |
| `github.repo` | `owner/name` of the repository the pull requests go to. |
| `repos` | `{ "<name>": { "path": "<local clone>", "github": "owner/name" } }`. `init --repo <path>` writes it. A goal's `--repo` names one. |
| `agent.preset` | The agent CLI. Now: `claude-code`. |
| `agent.cmd` | Any other agent CLI: the command to run. |
| `chat.webhook` | A webhook that gets one line per event. Or set `OF_CHAT_WEBHOOK`. |

## A runbook

```json
{ "id": "build", "description": "what it does",
  "steps": [ { "id": "make", "kind": "agent", "index": "index/build.md", "retries": 1 } ] }
```

| Step field | Meaning |
| --- | --- |
| `id` | The step name, unique in the runbook. |
| `kind` | `code` (a built-in call), `agent` (an agent run from an index file), `wait` (until a condition is true), `workflow` (another runbook). |
| `run` | For `code`: the call, such as `github.pr.open`, `github.pr.arm`, `tracker.comment`. |
| `index` | For `agent`: the index file, relative to this folder. `doctor` fails when it is missing. |
| `until` | For `wait`: the condition, such as `github.pr.merged`. |
| `workflow` | For `workflow`: the runbook id to run. |
| `retries` | How many times to run the step again when it fails. |

## A workflow

```json
{ "id": "ship", "description": "Audit, then build.", "runbooks": ["audit", "build"] }
```

## `tools.json`

```json
[ { "name": "gh", "check": ["gh", "--version"], "install": "how to get it" } ]
```

`check` is the command that must succeed; left out, it is `<name> --version`. `install` is the fix that
`install` prints when the check fails.
