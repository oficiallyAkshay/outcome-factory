# Changelog

## Next

- `adapters.agent.base` and `adapters.agent.remote` now reach every consumer, not only the worktree: the GitHub adapter's push, outbound-screen diff, host check and pull request base, and the generated-file conflict settling (which falls back to the remote's default branch, not a literal `main`).
- Schema migrations 26 to 28: the account pool's two tables (`account_usage`, `account_state`) that the accounts adapter used to create itself (26); the hash of the runbook a run started with (`runbook_hash`, 27), so a resume after a runbook edit runs the same steps; the change counter on alarms (28), so the stream can name an alarm by its change number.
- Schema migrations 29 to 31: `lessons.change` with its triggers, so the stream sends lessons (29); `runs.job_pid` and `runs.job_started`, so a takeover stops the old job's process group (30); triggers that refuse an unknown run state, step state, ticket intent or entry kind, and any change to or deletion of a question or an answer (31).
- Kernel rules, in one place. Claim epoch: each run has an `epoch` (schema migration 23) that a takeover adds one to; a job renews its claim only at the epoch it started under, so a job that lost its run stops and writes nothing more. Event retry and dead-letter: an event whose handling throws is tried again after 5 s, 30 s, 2 min and 10 min (`events.attempts`, `events.retry_at`, schema migration 24); the fifth failure is final: the event is marked handled and the engine records it once as a `finding` entry on its ticket (a failed note keeps its text as a note), so it is never retried again. Step guard: a trigger (`steps_run_open`, migration 25) refuses a step write once its run is done, failed, cancelled or superseded, and a done step is final. End reason: a run that ends carries `end_reason` (migration 21), `keep_open` (a review that wrote more work or asked) or `withdrawn`, written in the same statement as the move. Stream: reconnect with `Last-Event-ID` or `?since=` to replay missed changes; a number newer than the database sends one `reset` event.
- Outbound screen: before a push, the branch's diff is screened for protected paths (`screen.protected`, none by default), more than `screen.maxDeletions` (150) net removed lines, hosts the base never named (`screen.hosts` lists known ones) and private words (`screen.wordsFile`, a list kept outside the repository); a branch name, pull request title and body, the closing comment and the tickets a review writes are screened for private words. A stop is a question (`Approve` or `Refuse`) carrying a hash of the stopped lines, so an approval covers those lines only. An unreadable word list or diff refuses. `outcome-factory screen history <repo>` names commits that hold a private word.
- Safer merges: a merge is pinned to the head the engine pushed and refuses a fork's pull request; the engine reads the repository's allowed merge methods first and uses only those; a merged pull request's branch is deleted; `github.requiredCheck` (and `repos.<name>.requiredCheck`) names the one check that decides a merge, and with it set no merge is made or armed while that check's newest run on the base branch failed.
- Safe updates: an update probes the new code (its own `init` and `serve` on a spare port, answering `/api/version`) before the `current` link or the global npm install switches. A failed probe changes nothing and the update fails with the reason.
- A pull request that conflicts with main only in generated files is settled with no session: the run merges main into its branch, takes main's lock file and regenerates it, keeps both sides' lines of a changelog, and pushes. `adapters.github.generated` lists the files (`{ name, take: "main" | "union", run? }`; lock files of npm, pnpm and yarn and `CHANGELOG.md` by default). Any other conflict goes to the session as before.
- Stray pull requests: once an hour `serve` closes, with a comment, each open pull request on the engine's branches that no live run holds (a run that ended done keeps its own). `adapters.github.strays: "adopt"` lets an open ticket start again on its pull request instead.
- CI minutes and spend in the run record (schema migration 19 keeps old runs): once a run's pull request checks finish, the engine reads the GitHub workflow runs of its head and adds their minutes (`ci_minutes`) and spend (`ci_cost`, billable minutes at `adapters.github.minuteCost` by runner OS, GitHub's list prices by default), once per head.
- `POST /api/planner/stream`: the New outcome intake as an AI SDK UI message stream (protocol v1). The planner asks one question at a time, with up to four choices (an `askQuestion` tool part), until the outcome is clear, then proposes its title, done-when lines and plan (a `proposeOutcome` tool part). No new dependency: the engine writes the protocol's chunks itself. `POST /api/planner` stays for older pages.
- Cutover is measured: `outcome-factory compare [--lane <id>] [--since <date>]` prints each lane's gates (owner stops per 100 done, median time to merge, failures by kind) for the engine's runs and for the incumbent worker's results file (`cutover.incumbent`, JSON lines). A `plan-only` lane is the shadow: it records its picks and writes nothing outside. `POST /api/lanes/:id` with mode `live` (from another mode) answers `409` with both sides' gates until the lane's gate is met over `cutover.minDone` done (20 by default) on each side. With no incumbent file nothing is measured, so the gate is not met and only `force: true` (recorded as an override) goes live.
- A lane ability catalog: `lanes[].abilities`, a list of short lines, goes into the prompt of every agent run in that lane. The lane editor keeps it.
- A prompt budget: when an agent step's inputs (the index file's rules, the ticket's text, instructions and lessons, earlier step outputs) pass `promptBudget` characters (config or step; default 60000), the largest are cut first to one shared size and the small ones stay whole. The step's output records the characters cut from each (`cut`). This replaces the fixed cuts of 8000 characters of ticket text and 4000 of step outputs.
- Disk room: a new run starts only with `minFreeGb` (5 by default) free on the disk. A disk that could not be read is not a low disk: the log names why, never 0 GB, and new runs wait for the next pass.
- Worktrees: every run's worktree lives under one parent folder beside the database, `worktrees.noindex/<repo>` (`adapters.agent.worktrees` names another), instead of inside each repository. A worktree an older engine made is removed when its branch is next opened.
- A cancelled check on a pull request that waits to merge runs again once per run (`gh run rerun --failed`) before it counts as failed.
- Pause (`"paused": true`, hot reloaded) also ends running sessions, their tickets ready again when it lifts, and disarms armed auto-merges, which are armed again when their runs resume.
- Run watch: an agent alive with no output for `silent` seconds (agent config or step, default 20 minutes) is stopped with its process tree, and its step fails with kind `silent`.
- Learning: a lesson store in the kernel (schema migration 16: text, scope `all`, `repo:<name>` or `board:<name>`, status `proposed`, `kept` or `retired`, source runs). `GET /api/lessons` and `POST /api/lessons/:id`. The planner and the review keep the lessons the model returns as proposed; every agent prompt carries the kept lessons of its scope. `outcome-factory lessons import <folder>` fills the store from markdown lesson files; `outcome-factory learn` (and `"learn": { "everyHours": n }`, off by default) proposes lessons from the runs that ended since the last pass.
- The kernel refuses bad writes (schema migration 11 keeps old rows): one open run per ticket (a second process cannot start a second run; older duplicate open runs end as cancelled), a run that ended never moves again, and events are append only. Handled events are no longer pruned. A stage change and its entry, a ticket update, and a question with its stage are each one transaction.
- Derived stage: the tracker owns a ticket's intent (`open`, `held`, `closed`, `cancelled`; schema migration 9 keeps old rows), the engine its runs, and one function derives the stage from both. The tracker's "In Progress" never makes a ticket running: running means an open run. A run move writes its ticket's stage in the same transaction; the engine heals any stored stage that differs once, when it starts, so a ticket an older engine left at running with no run is ready again.
- A ticket in a tracker state the config does not map (Linear backlog and triage by default) is held and never built.
- A resume of an interrupted run never moves a done ticket back to running.
- A run left waiting on a ticket the tracker stopped or closed is cancelled (its worktree is removed), so a later reopen starts the ticket again. A merge the tracker closes first no longer runs the steps after the wait (such as the report comment).
- Builds: each run's worktree starts from a fresh fetch of the remote's default branch (`adapters.agent.base` to name another), not the local checkout.
- One branch per ticket, `of/<ticket>` (`adapters.agent.branchPrefix` sets the prefix), instead of one per run: a retry or a redo updates the same pull request.
- The push reads the remote branch first and pushes with that value as its lease, or plainly when the remote branch is behind; a push the remote turns away says so (`refused`).
- Errors carry a kind (`transient`, `conflict`, `checks-failed`, `billing`, `refused`, `silent`, `fatal`). A short GitHub fault in a wait step waits and checks again with a backoff instead of failing the run; a code step waits out up to six in a row.
- A run's worktree is removed whenever the run ends (done, failed, cancelled, paused). A paused run ends as `superseded` when a new run starts for its ticket.
- Outcome readiness: an outcome's children are work or gate (`kind`, schema migration 8; old rows are work). A gate (a closing ticket, a round review) never runs and never holds the review; the review starts once every work child is done or stopped. Gates come from a tracker rule (`gateTitles`, Linear `gateLabels`, none by default) or `kind: "gate"` on the ticket.
- Every outcome is reviewable: the Linear `parentJob` is `review` by default, a webhook keeps a known parent on its review job, and a head from the app (`source: ui`, no job or a job with no runbook) gets the review job through the same create verb as a typed goal.
- When the review says met, the outcome's gates close and the blocks it holds on other tickets are released on the tracker (`unblock`).
- Review rounds have a cap (3 by default, `with.rounds` on `outcome.apply`). At the cap the outcome asks its owner instead of writing more work.
- Lanes are rows: a filter by repository or tracker team, and a fixed slot count, plus one catch-all lane. An outcome lives in the lane of its home repository or team, and all its build tickets run there.
- Inside a lane, slots go by outcome order; `PUT /api/outcomes/:id/place` sets it. One outcome waits on another only through a blocker between their tickets. The waves of the first lane rows are gone: schema migration 9 drops the `wave` column, and a place call with a `wave` gets `400`.
- Pools run some jobs (triage, review) for every lane. The machine total is the sum of all slots.
- Removed: lane min and max, rank, outcome caps, rank lending and aging. A config with lanes by jobs still loads: review and triage lanes become pools, the rest one catch-all lane.
- A config with lanes by outcomes still loads and keeps its meaning: each such lane stays a lane with its outcomes, jobs, mode, rank and min, and they share the machine total (`slots`). An outcome no lane lists gets no lane unless there is a catch-all lane.
- Kept from 0.3.0 in the new router: each tick only the builds a fresh plan picks keep running (work placed ahead takes the slot, equal work never swaps, a build of an off lane stops); a run that only re-checks its wait holds no slot; a ticket with an open run is never started twice.
- `GET /api/lanes` has a new shape; `PUT /api/lanes` saves lanes from the web page. The Linear adapter stamps each ticket with its team key.
- `why` lines are shorter: `3rd in web, 2 slots`, `Blocked by ABC-9`, `Waits for your answer`.

## 0.3.0

- Security: a write (POST) to the local API from a web page on another origin is now refused with 403 before it runs, even with no token set, so a web page can no longer start an agent run.
- The companion-tools list no longer links to or installs two tools from a private address, and one private entry is removed; the leak scan is clean again.
- Fixed: one event that fails (for example a note when the agent is unavailable) no longer stops every controller tick; the failure is logged and the tick carries on. (Superseded in Next: the event is retried after a back-off and dead-lettered after five tries.)
- Fixed: a command that ignores SIGTERM, or leaves a child holding its pipes, no longer hangs a step forever; it is killed as a group after a grace period and the step fails with a timeout.
- Fixed: a Linear stage move or comment that keeps failing is skipped after three tries and recorded as a finding, so later entries still reach Linear.
- Fixed: a Linear install scoped by outcomes now reads tickets at every depth under a listed outcome.
- Fixed: tickets a workflow files now keep their text as the ticket body, and tickets created on Linear get their runbook as a job label.
- Fixed: opening the work database waits for another process's lock instead of failing with 'database is locked'.
- Fixed: the update check can no longer freeze the serving process on a hung npm; npm and tar calls time out after 5 minutes.
- `of status` now lists a failing tracker pull or push with its last error, how many times it failed in a row and when it last worked; `--json` and `/api/stats` carry a `tracker` entry.
- The Pages deploy leaves the footer numbers out when the Clonometer ledger has had no commit in 7 days, so stale figures are no longer shown as current.
- The documented "update" (auto, everyHours) and "cors" config keys now load instead of stopping the engine at start.
- Code steps (github.release, github.pr.open, github.push, github.pr.merge, question.ask) now take their settings from the step's "with" block.
- The Node floor is now 22.13, the first Node 22 release that loads node:sqlite without a flag; doctor, engines and the docs say so.
- The build index no longer tells the agent to name a branch or push; it commits in its own checkout and the engine pushes, so a switched branch can no longer end in a done run with no pull request.
- The audit index states its own checks and done-when instead of pointing at a checklist file that never shipped.
- Docs: the template README lists the Linear `team` (one key or a list), `teamRepos`, `skipTitles` and `outcomes` options; docs/api.md lists `GET /api/integrations` and `POST /api/integrations/:id/install`; CONTRIBUTING names the local board as the default tracker.
- Added since 0.2.0 (#53-#58): the planner route `POST /api/planner`; a run's worktree is made with no checkout hooks and its own branch is pushed; an install can read only its `outcomes`; companion-tool logins and the integrations routes (`GET /api/integrations`, `POST /api/integrations/:id/install`); one install reads many Linear teams, with `teamRepos` and `skipTitles`.
- The work database now makes the intake table itself (migration 6), and the Linear tracker keeps its push cursor in the database, so a restored or copied database no longer pairs with a stale linear-cursor.json. A cursor file from an earlier version is still read once.
- A run's heartbeat no longer extends its claim to 15 minutes after each step; the claim follows the run's own TTL, so a job that dies is resumed sooner.
- Cancelling a waiting or interrupted run now moves it only from those states; a run that has already ended is left alone.
- The serve loop now deletes handled events older than 30 days on each pass, so the state database stops growing without bound.
- A pull-request merged check now makes one gh pr view call instead of three, cutting GitHub API use for waiting pull requests.
- The in-memory test tracker is no longer shipped in the npm package.

## 0.2.0

- Updates: `serve` installs a newer release and restarts on it at once; running jobs keep running through the restart and nothing runs twice. `update` and `version` commands. The release carries the Mac app download over.
- The local board: with no tracker set, tickets live in the engine's own database. `goal` and `POST /api/goals` type a goal; `init --repo` writes a config that needs only Claude Code and the GitHub CLI.
- The public website in `site/`, deployed by the pages workflow.
- Clone counts (clonometer) and the repository numbers file (footfall).
- README, CONTRIBUTING, AGENTS.md and these docs, written to the readmerlin rules.
- Outcome review: a parent ticket is reviewed once its children settle, and closes, writes the next tickets, or asks.
- An agent CLI that exits non-zero reports its result line, with proof.
- A tracker pull or push that fails (no LINEAR_API_KEY, Linear down) logs one line; the tick still runs, so events posted to `/api/events` still become tickets.

## 0.1.0

- The engine: tracker sync, the work database, lanes, runbooks, workflows, questions, and the HTTP API.

Back to the [README](../README.md)
