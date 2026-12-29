# Outcome Factory config

This folder is a config repository for Outcome Factory. Keep it in git. The engine ships no runbooks of its own:
it reads them from here.

```
outcome-factory install <git url or folder>   # clone, check tools, write the service
outcome-factory doctor                         # check this machine; each line says PASS or FAIL and the fix
```

`install` clones a git url to `~/.outcome-factory/config` (or `--dir`), or uses a folder where it is.
Run it again to pull the newest config. Add `--no-service` to skip the service file.

## Files

| Path | What it holds |
| --- | --- |
| `outcome-factory.json` | The settings. Every top-level field is below, with the main `adapters` fields; a test keeps the top-level list whole. The schema (`schemas/config.json`) names the rest, such as `agent.timeout`, `agent.model`, `agent.permissionMode` and `agent.silent`. |
| `runbooks/*.json` | One runbook per job kind: the steps that make a ticket's goal true. |
| `workflows/*.json` | A workflow: a runbook made of other runbooks, run in order. |
| `index/*.md` | Your own lines for an agent step's instructions. The engine ships the instructions themselves and reads them at each step; this file holds only the lines you add, and the engine never writes it. |
| `tools.json` | The tools this config needs. `install` checks each one. |

## `outcome-factory.json`

| Field | Default | Meaning |
| --- | --- | --- |
| `paused` | `false` | When true, the engine reads and serves but starts no job and ends running sessions, so no agent merges. |
| `cards` | `{}` | `npm`: show the npm setup card on a question. On by default; `false` turns it off. Read live. |
| `minFreeGb` | `5` | The free disk space in gigabytes under which the engine starts no new job. |
| `classes` | the built-in list | The owner's classes a stop or a question may carry; a class outside the list becomes `other`. |
| `port` | `7420` | The port of the API and the web view, on 127.0.0.1 only. |
| `db` | `state/work.db` | The SQLite file, relative to this folder. Keep `state/` out of git. |
| `snapshots` | none | `{ "copyTo": "<folder>" }`: a folder on another disk or volume that also receives each hourly copy of the SQLite file. The copies beside the file are `state/work.db.snapshots/`. |
| `web` | `null` | A folder of web files to serve, or `null` for none. |
| `runbooks` | `runbooks` | The folder of runbooks. |
| `workflows` | `workflows` | The folder of workflows. |
| `lanes` | | The lanes. Each outcome lives in one lane and its tickets run there. See below. |
| `laneOrder` | | The order the app lists the lanes in and they start work in, as lane ids. The app saves it with `PUT /api/lanes/order`. A lane it does not name comes after, in config order. When it is saved, the lanes' `rank` is not read. It changes no routing and no slot count. |
| `pools` | `[]` | Pools of slots for some jobs (triage, review) over every lane. See below. |
| `adapters` | | How the engine reaches the outside. See below. |
| `tools` | none | The file that lists the tools, usually `tools.json`. |
| `$schema` | none | The schema file, for editor checks. |
| `version` | none | The config format version. |
| `slots` | `2` | The total of jobs that run at the same time, when no lane or pool sets its own. |
| `sideJobs` | `3` | How many side jobs run on this machine at once: an outcome's review, a proof check, a done report and a filing run. They hold no slot, so no lane, pool or `slots` counts them. Proof checks take all but one of these places. |
| `code` | none | The folder of code steps that workflows can run, relative to this folder. |
| `cards` | `{ "reviews": false }` | `reviews` lets a question carry a page or file card. Off by default; every question then keeps its plain form. Read live, with no restart. Turn it on only in a test copy of the board. |
| `companions` | none | The helper program chosen for each role: `agent`, `logins`, `cleanup`, `resources`. The web page writes it. |
| `designMethod` | off | The design method a board requires: step names for the full and short path, extra steps for one kind of work, and how the engine sets the kind. With none, nothing changes. |
| `spillproof` | on | Spillproof is a separate open-source tool from the same maker. Before a job makes a repository public, it audits the exact commit for leaked secrets and private words, and a find stops the switch. `enabled: false` turns it off, with no reminder; `privateList` names your private list; `command` names the program. |
| `cards` | off | `reviews: true` turns on the check of page changes in a question: each change gives its own before and after picture, and the engine sends back a bad pair. Off, no question is refused for its pictures. |
| `update` | `{}` | `auto` (default true) installs a newer release; `everyMinutes` (default 1, at least 1) is the check interval; `minMinutes` (default 0) is the least time between two updates; `everyHours` still works and wins when set. |
| `updaters` | `[]` | Tools that update themselves on a machine: each `{ "tool", "machine", "version" }`, where `version` is the `sh` command that prints the installed version. A blocked question of how a listed tool's version reaches its machine is not asked: the step waits, `serve` reads the version back every 5 minutes, and a match logs a `release-wait` entry and resumes the run. See `outcome-factory serve`. |
| `learn` | `{}` | `everyHours`: the interval of the learning pass. Off when not set. |
| `strays` | `{}` | `everyHours` (default 1): the interval of the stray pull request sweep. |
| `cards` | `{}` | Cards of the app. `commands` (default `false`) draws a question's commands as cards; it ships off, the engine reads it live, and a card that cannot draw leaves the question in its usual form. |
| `chatPlant` | `{}` | The planted chat press each hour: `url` of the app (default: the engine's own page server), `chrome` and `selectors` (optional). See [questions](../docs/reference/questions.md). |
| `chat` | `{}` | `writingContract`: the path of a text file on this machine. Its whole text goes to the chat reply agent and is never logged or stored; with none, or an unreadable file, a short built-in contract is used. `answersOutcome`: the outcome whose line the answers check files a wrong reply under (with none, the check job does not run); `answersLine` (default 1), `answersRepo` and `judgeModel` tune it. |
| `githubPollSeconds` | `30` | How often the engine reads GitHub for the pull requests, CI runs and releases a waiting proof names; 0 turns it off. |
| `pullBackoffSeconds` | `30` | The base wait after a failed tracker pull; it doubles per failure in a row. |
| `pullBackoffMaxMinutes` | `15` | The longest wait after failed pulls. |
| `screen` | `{}` | The outbound screen: `protected` paths, known `hosts`, `wordsFile`, the private word list, and `wordsSources`, the files it is made from (a list older than them refuses). |
| `filing` | `{}` | How an outcome files new work. `preferences`: an ordered list of short rules the outcome review's agent reads when it decides a shape (a string, or `{ rule, source, workstream, lane, shape }`: `source` is `review` or `audit-pick`; `shape` is `single` or `per-repo`, which the deterministic fallback follows). With none listed, the audit-pick rule is the default: the picked findings are tickets under the outcome that holds the audit, on the Done-when line they serve, in blocking order; only a pick that no open outcome serves gets one outcome per repository, wrapped in one compound outcome named for the audit. `alarms`: `{ under, repo }`, the open outcome that holds the fix ticket of a recurring engine alarm, and the repository that ticket changes. On a board with work streams and no such outcome, no ticket is filed and an alarm says so. |
| `cors` | `[]` | Origins that may call the API from a browser. |
| `proxy` | none | `{ "logins": [...], "origin": "https://..." }`: the logins a private-network proxy may forward, and the one https origin its page may write from. With none listed, a proxied request gets 403. A boot key. See `docs/api.md`. |
| `webhooks` | `{}` | `publicUrl`: the public address of this engine; `githubUrl` and `port`: a public address and a local port for the GitHub webhook alone; `fallbackMinutes` (default 10): the interval of the tracker pull and the GitHub poll once webhooks exist. See `outcome-factory webhooks register`. |
| `limiter` | `{}` | `enabled` (default `true`): the pacing of GitHub writes. With `false` no write waits for a turn or is refused for want of one, and writes are still counted; a wait after GitHub's own rate-limit answer still holds, and the checks of what goes out stay on. A live key: the engine's own writes and every turn asked follow it at once; an agent session already running keeps the value it started with. `farUrl`: the address of this engine on the private network, which jobs on the other machine use to ask the GitHub write limiter for a turn. It is never `webhooks.publicUrl`. A port that can be public (443, 8443, 10000) is ignored. `farUrl` is a boot key. See `docs/api.md`. |
| `pullEverySeconds` | `30` | Seconds between tracker pulls. A live key: a change applies at the next pull. The `serve --every` flag overrides it. |
| `limits` | `{}` | The engine's policy limits. Each key left out keeps its default: `claimTtlSeconds` (60, at least 15), `outputCap` (65536), `resumes` (3), `transientTries` (6), `recheckMinutes` (10), `graceSeconds` (30), `reviewRounds` (3), `stepTimeoutMinutes` (30), `eventTries` (5), `eventRetrySeconds` ([5, 30, 120, 600]; the last value repeats), `stepBackoffSeconds` (15), `stepBackoffMaxMinutes` (15), `startFails` (5), `cancelKillSeconds` (15), `jobKillSeconds` (5), `callSeconds` (120: a tick's adapter call, a gh or git read, an agent interpret call), `pushSeconds` (300: a git push, an agent reply to a note), `killGraceSeconds` (5), `clockJumpSeconds` (5). The planner's model call ends 20 s before `api.modelSeconds`. The defaults of the pull backoff, the webhook fallback and the step timeout are in `src/policy.mjs`; the config keys `pullBackoffSeconds`, `pullBackoffMaxMinutes` and `webhooks.fallbackMinutes` override them. |
| `api` | restart | Limits of the API's slow routes: `modelSeconds` (200, a planner or agent call), `processSeconds` (30, tool and role calls), `installMinutes` (6) and `busy` (4 concurrent slow requests; more get 429). |
| `guard` | none | A busy machine starts no new slots: `maxLoad` (default 1.75, load per core) and `minFree` (default 0.05, free memory share). `verdict` (default `~/.virama/verdict`, `null` turns it off) is Virama's verdict file: while its fresh verdict says `hot`, the factory's total drops by 1 for each new verdict, down to 1; while it says `cool`, it rises by 1 for each, back to the Settings total. The lowest-ranked runs over the lower total stop and keep their commits; a run with a pull request finishes. `GET /api/stats` shows it as `heat`. |
| `meters` | none | Extra sources of `GET /api/meters`, each `{ "command": [...] }` or `{ "file": "..." }` with optional `everySec` and `maxAgeSec`: `thermal` (`hot` or `cool`; without it the load guard decides), `units` (the output of `cswap list --json`, or `{ left, total, accounts }`) and `credit` (`{ usd, keys: [{ label, usd, nextAt }] }`). Processor, load, memory and disk need no source. |

### A lane

A lane is a row: a filter and a fixed number of slots. How many jobs run at the same time is the sum of
the slots of every lane and pool.

| Field | Meaning |
| --- | --- |
| `id` | The lane name. |
| `key` | What the lane filters on: `repo` (an outcome's repository) or `team` (its tracker team). One kind per install. |
| `values` | The repositories or teams of this lane. A value is in one lane only. A lane with no `key` and no `values` holds only the outcomes labelled for it; such lanes share the machine total (`slots`). |
| `catchAll` | `true` for the one lane that takes every outcome no other lane names. It has no `key` or `values`. |
| `slots` | How many of this lane's tickets run at the same time. |
| `mode` | `live` (the default) or `off`. See `outcome-factory lane`. |

An outcome lives in one lane. Its `stream:<lane id>` label puts it in that lane, keyed or not. Else the outcome's own `repo:` label (or its
`team`) picks the lane whose `values` hold it. An outcome that spans repositories carries one `repo:` label for each, and
the lane whose `values` hold them all takes it. An outcome with no repository label, or with labels in two lanes, goes to
the catch-all lane, whatever repositories its tickets use, and its tickets do not start there. On a board with other lanes, each open
outcome in the catch-all asks you once "Which work stream runs this?", with the live lanes as choices; your answer is written as its
`stream:` label. A `stream:` or `repo:` label added in the tracker closes the question. A config of an earlier version that lists
outcomes in a lane (`outcomes`) is moved once at the start: each listed outcome gets the `stream:` label, and the lists leave the file. An outcome never takes a repository from
`tracker.teamRepos` or from a guess, and the engine writes no `repo:` label on it. An outcome filed from your picks on
another outcome sits beside that outcome and is filed with its `stream:` label. A child outcome with no lane of its own takes
the lane of the outcome above it. Adding or changing tickets never moves an outcome to another lane. An outcome that is no
ticket (`outcomeFrom: "project"`) takes the most common repository among its tickets. All its build tickets run in that lane. Inside a lane, free slots go to outcomes by their
`order` (creation order, until the web page moves one). One outcome waits on another only through a blocker
between their tickets. A ticket that waits on a blocker or on your answer holds no slot. Blockers may cross lanes.

### A pool

| Field | Meaning |
| --- | --- |
| `id` | The pool name. |
| `jobs` | The job kinds this pool runs, for every lane. A job is in one pool only. |
| `slots` | How many of these jobs run at the same time. |

The template has one catch-all lane `main` and a `reviews` pool for the review and triage jobs. A review takes no slot of its pool (`sideJobs`); a pool with 0 slots still starts none.

An outcome is a parent ticket. On the local board (`"tracker": { "kind": "local" }`, the default) a typed goal
(`outcome-factory goal "..."`) is one, and so is a head made in the app. With Linear, a parent gets the review job too
(`parentJob`, `"review"` by default). A parent runs the `review` runbook: its open work children hold it, and once
they all settle the review checks its "Done when" lines. A line whose own tickets all settle first is reviewed on
its own (a line review): it is ticked when met or gets new tickets, and the outcome stays open. An outcome with one line
has no line review. Once no work child is open, the whole review judges every line again, the tickets tied to no line,
and whether the lines together meet the goal. Only it closes the outcome, writes the next tickets under it
(with their blockers), or asks one question on it. Each review is one run, so an outcome measured by a number keeps
writing rounds until the number is reached, up to the round cap (3 by default, counted per line for line reviews and apart for the whole review; set `"with": { "rounds": n }` on the
`outcome.apply` step). At the cap the outcome asks its owner whether to go on.

A review judges work only, never a line that has a proof. The `proof-check` runbook reads proofs: when an outcome has due
proofs, the engine starts one run of it on that outcome, beside the outcome's own run. It holds no slot: the setting `sideJobs` says how many such side jobs run at once. One
session reads every due proof (the cheapest model, `models.check`; a judged-text source uses `models.judge`, else the configured
model) and gives one check-in for each; the engine counts them, sets each line's state and closes a met line. Its instructions are
`index/proof-check.md` (the engine's shipped file, then the config's own lines). A paused work stream, or one with 0 slots, starts no check
and writes the check-in "skipped: stream paused"; a check past the limit waits until one ends.

When the count leaves a proof red (a check-in that misses after the one before it met, a Clock proof that missed 3 check-ins in a row with no fix open, or unread), a second step, `why` (`index/proof-why.md`), runs in the same session on
the work stream's build model. It finds out why and picks one of four for each red proof: not yet (nothing is filed), work (one build
ticket under the line; the proof keeps counting while it is open, and the line closes once it is done and a good reading follows), cannot read (an unread check-in with the reason; a
ticket only when the same reason repeats for 6 reads in a row, or a day of them on a daily proof) or proof is wrong (the corrected proof is saved through the edit route; a looser target is
one question to the owner). It investigates and files, and never writes a fix itself. At most one open ticket filed by a proof is under
a line at a time.

A child is work or a gate. A gate (a closing ticket, a round review) never runs and never holds the review; it is
closed when its outcome closes. When the outcome closes, the blocks it holds on other tickets are released too.
A child is a gate when the tracker's gate rule matches it (`tracker.gateTitles`, `tracker.gateLabels`) or when it
says `kind: "gate"`.

### `adapters`

| Field | Meaning |
| --- | --- |
| `tracker.kind` | The board. `local` (the default, also when `tracker` is left out): tickets live in the work database. Or `linear`, or `github-issues` (alpha: one repository's issues; see `docs/github-issues.md` in the engine), or `jira` (alpha: one Jira Cloud project; see `docs/jira.md`). |
| `tracker.site` | Jira only: the site, such as `your-site.atlassian.net`. |
| `tracker.email` | Jira only: the email of the account the API token belongs to. Or set `JIRA_EMAIL`. |
| `tracker.issueType`, `tracker.subtaskType` | Jira only: the issue type of a new ticket (`Task`) and of a new ticket under a task (`Subtask`). |
| `tracker.repo` | GitHub Issues only: `owner/name` of the repository whose issues are the tickets. |
| `tracker.readyLabel` | GitHub Issues only: the label that brings an open issue onto the board and starts it. `for-of` by default. |
| `tracker.team` | Linear: the team key, or a list of keys. One install then reads every listed team. GitHub Issues: the ticket id prefix (`GH` by default: issue 12 is `GH-12`). Jira: the project key. |
| `tracker.teamRepos` | Linear, GitHub Issues and Jira: `{ "<team key>": "<repo name>" }`, the repository a build ticket with no `repo:` label lands in. An outcome never takes it. |
| `tracker.skipTitles` | Linear only: title patterns (regular expressions) never built. A skipped child still holds its outcome's review; a closing ticket is a gate instead. |
| `tracker.gateTitles` | Title patterns (regular expressions) that make a child a gate: it never runs and never holds its outcome's review, and it closes with the outcome. None by default. |
| `tracker.gateLabels` | Linear only: labels that make a child a gate. A gate the review files gets the first one. None by default. |
| `tracker.commenters` | Ignored. An older config may still hold it: the engine never reads tracker comments, so no comment answers a question or instructs a run. |
| `tracker.parentJob` | Linear only: the job a parent ticket runs. `review` by default, so every outcome is reviewed. |
| `tracker.outcomes` | Linear only: the outcome ids this install works. When set, only those outcomes, every top-level ticket made in the teams after the first pull with this list, Urgent tickets, and their child tickets are read. A new outcome needs no listing: it comes in on the next pull. An older outcome not listed stays out. |
| `tracker.readKey` | Linear only: `{ "column": "<name>" }`, the Pool Shark column whose keys serve the reads (`poolshark lend <column>`; its keys are read only). A key Linear limits is reported to the pool with 0 calls left and the read goes on at once with the next one. Comments, status moves and new tickets go with `LINEAR_API_KEY`, and so does every read when the pool has no room or does not answer. Left out: `LINEAR_API_KEY` serves everything. |
| `tracker.apiKey` | Leave it out. The key comes from `LINEAR_API_KEY` (Linear) or `GITHUB_TOKEN` (GitHub Issues) or `JIRA_API_KEY` (Jira) in the environment. |
| `github.repo` | `owner/name` of the repository the pull requests go to. |
| `github.requiredCheck` | The one check the engine reads on a pull request and on main, such as `gate`. Empty: the checks GitHub requires for the branch, else every check. A failed check that is also red on main is not held against the pull request. GitHub's own branch rules decide what may merge. |
| `github.readToken` | `{ "lend": [<command>], "report": [<command>] }`: a pool that lends a GitHub token for the engine's REST reads. A GitHub App installation has its own hourly budget, apart from the login's, so the reads spend that one and the login keeps its 5,000 calls for the writes. `lend` prints one JSON line `{ secret, lease, lease_ends_at }`; `report` takes `<lease> --remaining <n> --reset-at <time>`. Pool Shark's `lend` and `report` fit. A write, a pull request call and any read the lent token is refused go with the `gh` login, as with no pool. |
| `github.mergeToken` | No merge uses it now: the agent merges with `gh`, and never gets this token. An older config may still hold it. |
| `github.deploy` | A deploy environment, such as `production` (also a key of each `repos` entry). No step waits for it: the merge ends a ticket. |
| `github.releaseWorkflow` | The workflow file that releases the repository when it has no version tags, such as `app.yml` (also a key of each `repos` entry). A merged fix is then in the version the first successful run of it on the base branch that holds the merge prints as `"version": "x.y.z"`, and a fix no run holds yet starts this workflow, not `release.yml`. Empty: version tags and `release.yml`. |
| `repos` | `{ "<name>": { "path": "<local clone>", "github": "owner/name", "requiredCheck": "<check>" } }`. `init --repo <path>` writes it. A goal's `--repo` names one. |
| `agent.preset` | The agent CLI: `claude-code` (the default), `codex` or `gemini-cli`. |
| `agent.cmd` | Any other agent CLI: the command to run. A custom `cmd` also needs `agent.args` and `agent.output`; without them it keeps the preset's arguments. |
| `agent.args` | The arguments of `agent.cmd`. The prompt goes in on standard input. |
| `agent.output` | What the CLI prints: `text`, or `stream-json` (the claude-code stream). |
| `agent.denyServers` | A list of tool server names the agent jobs do not start. Only those names are left out; every other server still starts. |
| `agent.branchPrefix` | The prefix of each ticket's branch. Default `of/`: ticket `ABC-12` builds on `of/ABC-12`. |
| `agent.base` | The branch each run starts from, fetched fresh. Default: the remote's default branch. `HEAD` keeps the local checkout. |
| `agent.remote` | The remote to fetch from. Default `origin`. |
| `agent.secretVaults` | The 1Password vaults the engine reads. A step the engine machine starts itself gets every key of these vaults: each item whose title is a variable name (capitals, digits and `_`, not first a digit), its `credential` field, else its password field, as that variable. A name that starts `CELL_`, `OP_`, `ANTHROPIC_` or `CLAUDE_CODE_OAUTH` is never a key. A step's `secrets` may read only from these vaults. A step on a cell gets the keys of the cell's own vault instead. Not set: none. |
| `chat.webhook` | A webhook that gets one line per event. Or set `OF_CHAT_WEBHOOK`. |
| `chat.token` | A Slack bot token. With `chat.channel` it posts through the Slack Web API and replies in a thread; it wins over `chat.webhook`. Or set `OF_CHAT_TOKEN`. |
| `chat.channel` | The Slack channel id the token posts to. Or set `OF_CHAT_CHANNEL`. |

## A runbook

```json
{ "id": "build", "description": "what it does",
  "steps": [ { "id": "make", "kind": "agent", "index": "index/build.md", "retries": 1 } ] }
```

| Step field | Meaning |
| --- | --- |
| `id` | The step name, unique in the runbook. |
| `kind` | `code` (a built-in call), `agent` (an agent run from an index file), `wait` (until a condition is true), `workflow` (another runbook). |
| `run` | For `code`: the call, such as `repo.check`, `github.look`, `tracker.comment`. |
| `index` | For `agent`: the index file, relative to this folder. `doctor` fails when neither the engine nor this folder has one of that name. |
| `when` | For `agent` and `code`: the id of a built-in check, such as `github.unlanded` (the work is not on main yet). The step runs only when the check says yes; else it is done with nothing to give. |
| `until` | For `wait`: the condition, such as `github.pr.merged`. |
| `workflow` | For `workflow`: the runbook id to run. |
| `retries` | How many times to run the step again when it fails. |
| `description` | A note on what the step does. |
| `label` | A short line in plain present tense that the app shows while the step is the ticket's current step, such as `Writing the change` (at most 80 characters). |
| `with` | Settings the step passes to its call or agent, as an object. |
| `command` | For `code`: the shell command to run. |
| `text` | For `code`: text the call uses, such as a comment body. |
| `timeout` | Seconds the step may run before it fails. A step that lands its work gets 2 hours at least, and no more than the longest job of another machine when that is shorter. |
| `onFail` | For `code`: the id of an earlier `agent` step to send back to when this step fails, such as a refused push. The agent gets the failure as its input. |
| `onConflict` | For `wait`: the id of an earlier `agent` step to send back to when the work is not on main. With `github.pr.merged` that is a red check, a conflict, or a pull request that is open, closed or missing. |
| `maxRedo` | How many times `onFail` or `onConflict` may send the run back (0 to 10; 2 by default). Past it, the run fails. A send-back for checks that only still run is not counted. |
| `model`, `maxTurns`, `permissionMode` | For `agent`: override the config's value for this step. |
| `denyServers` | For `agent`: a list of tool server names this step does not start. Overrides `agent.denyServers`. |
| `silent` | For `agent`: seconds without output before the step fails. |
| `promptBudget` | For `agent`: the most characters of input to send; the largest inputs are cut first. The instruction text counts but is never cut, and neither are the earlier step outputs. |
| `session` | For `agent`: the id of an earlier agent step of the run. This step goes on in that step's session, with its context. |
| `fan` | For `agent`: the name of a helper plan in code (`design.draw`). The engine starts the step's helpers, then its agent, which reads their answers. Such a step starts in a new session. |
| `purpose` | For `agent`: `check` is a proof check's read step. It runs on `models.check` (Claude's small model when none is set), or on `models.judge` when a judged-text proof is due. |
| `secrets` | For `agent`: the 1Password items the run reads, each `{ "env", "vault", "item", "field" }`. The run gets each value as the variable `env`. It reads only these items, only from `agent.secretVaults`, with the service account token `OP_SERVICE_ACCOUNT_TOKEN` and no prompt. The engine masks each value in logs, comments, questions and pull requests, and refuses a push that holds one. |
| `needs` | For `agent`: what the step needs of the machine it runs on, by name, such as `["signed-in-browser"]`. The run goes only where the sheet of the machine says it has every name. |
| `facts` | For `agent`: the board facts the step needs, read by the engine and put in the step's prompt, so a step on another machine goes on there: `status`, `alarms`, `cells`, `ticket:<id>`, `outcome:<id>`, `settings:<name>`. Read only and masked. A token, a secret or the whole settings file is refused. |

## How a build lands

The agent that writes a change also lands it. It pushes the branch and fixes what a push hook refuses. It opens the pull
request with `gh`, fixes a red check and resolves a conflict by a merge of main. Then it merges. It waits for no other
pull request. When main already holds the work, it closes its pull request and says so.

While the checks run, the agent ends its turn and the run holds no slot. GitHub's messages tell the engine when the
checks end or the pull request closes. The engine then starts the agent again in the same session, before any new work.
With no message for 15 minutes the engine reads the pull request once. An agent on another machine cannot go on in its
session: it waits itself, and it reads the checks at most once in 10 minutes.

The engine makes no push, pull request or merge for a build. At the `landed` step (`until: github.pr.merged`) it reads
GitHub. Merged: the run goes on. Nothing that main lacks: the run ends with no pull request. Anything else goes back to
the agent with the exact state. A ticket is not done while a pull request of one of its runs is open.

Some work does not land at once. Work for the owner's look is committed and not pushed: the `look` step
(`github.look`) asks him, and the `land` step lands it after his yes. A page change in a runbook with a page review
waits for that review the same way.

A run that began under an older runbook meets the same rules. Its `github.push` and `github.pr.open` steps do nothing,
`github.pr.arm` only asks for the look, and its merge wait sends the work to the agent.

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
