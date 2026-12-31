# stops

```bash
outcome-factory stops --repeats [--hours <n>] [--config <file>]
outcome-factory stops --hours <n> --unsaved [--config <file>]
outcome-factory stops --hours <n> --cold [--list] [--config <file>]
outcome-factory stops --hours <n> [--config <file>]
outcome-factory stops --no-cause [--hours <n>] [--config <file>]
outcome-factory stops --canceled [--hours <n>] [--config <file>]
outcome-factory stops --moot-waits [--config <file>]
outcome-factory stops --old-waits [--config <file>]
```

`stops --repeats` prints one number: how often a ticket started its job again with nothing changed since its last run ended. The goal is 0. It reads the database and changes nothing. `--hours` is the window (default 24).

The number adds five parts. Each part is computed again from the stored runs, entries and tickets.

| Part | Adds |
| --- | --- |
| Starts with no rule | Each run started in the window that records no rule that allowed it. |
| Rules not borne out | Each run that names one of `a` to `g` that the stored facts do not show. |
| Loops | Each ticket started more than 3 times in one hour, with the same record at the end of each of those runs. |
| Overdue starts | Each ticket for which a cause cleared more than 1 hour ago, that the start plan would place now, and that has not started. |
| No run | 1 when no run started in the window. |

Proof checks, watcher looks, reports and filing runs run on their own clocks. They are not judged or counted.

## The restart rule

A ticket starts the same job again only when something changed since its last run ended. Each run keeps a record of its inputs when it ends. The inputs are the ticket's title, text, labels, repository, parent, each blocker and child with its stage, the Done-when lines and their states, the pull request events, the owner's answers, instructions and notes, the time it was reopened, and the job's runbook. A line the engine or an agent wrote is never an input, and neither are the main head, the engine version, ranks or times. The engine's own later writes to the ticket (a comment, a label, a blocker, a filed child) move the record with them.

The start writes which rule allowed it:

| Rule | Meaning |
| --- | --- |
| `first` | No earlier run of the job, or the last run has no record. |
| `new job` | An earlier run was of another job. |
| `a` | The inputs differ: a person or an outside event changed them. |
| `b` | What the run waited for ended: a ticket it waited on closed after the run ended. |
| `c` | What stopped the run cleared: a holder of its slots ended, the slot count rose, a person's order change moved it into the running set, heat ended, or a hold is gone. A run that ended by a restart, a crash, a time limit or an unreachable machine clears at once. |
| `d`, `e` | A retry time or a new engine release came. Both resume the waiting run under its own id. |
| `f` | The owner answered, chose Try again, restarted or reopened the ticket. |
| `g` | A proof line of the outcome still has no number at the time its review looks ([what the engine files](ticket-engine.md#fix-tickets-the-engine-files)). |

A start with none of these is refused. The card reads `held: nothing changed since its last run ended (<cause>)`. The engine files one fix ticket for it, and raises one alarm when it cannot. It does this once for each ticket and each unchanged record, and only when the start plan placed the ticket.

## stops --unsaved

`stops --unsaved` prints one number: how many stops lost work, or may have. The goal is 0. It reads the database and changes nothing. `--hours` is the window (default 24).

Each cut of a run writes one `stopped` entry on its ticket, with its cause. A cut is a stop sign, a blocker, heat, a pause, a changed order, a cancel by the tracker, a time limit of a step, and a job that died (found at the next start). A run that ends by its own step's result is no cut. A second cut of one run is `stopped:<run id>:<n>`. The save of a stop writes its own `saved:<run id>:<n>` entry, marked `whole` only when every listed file was read back and, for a run with a remote, the saved head was pushed to the run's own branch (a refused push leaves the save not whole, and the worktree is kept for the next try).

The number adds two parts:

| Part | Adds |
| --- | --- |
| Unsaved stops | Each `stopped` entry in the window with no whole `saved` entry of the same run, written at or after the stop and before the run's next cut. One stop written twice counts once. |
| Test stop | 1 when no test stop saved whole in the last 24 hours. |

### The test stop

Once a day the engine makes a throwaway repository and run folder in its scratch space. It writes a tracked edit, an untracked file, an ignored file, a `.proof/` file and a file that holds a key shape built at run time. It stops that run through the save a real stop calls, reads each file back, records the result with its time and removes the throwaway. It starts no agent and uses no run slot. A failed test stop raises one alarm. A test stop that cannot make its folder counts as not passed. A test stop that a restart cut runs again and leaves no folder behind. A day with no stops prints 0 only when the test stop passed.

The test stop runs by default, within an hour of the engine's start and then once a day. Set `selfTest: false` in the engine config to turn it off; the number then keeps its 1 until the test stop runs again.

## The start from saved work

A ticket that starts again uses the newest `saved:` entry of the ticket. This holds for a new run and for an interrupted run that goes on under the same id.

1. The worktree reads the ticket branch on the remote and the local branch. When both hold work, the side that holds the newest saved commit goes on. The other side is kept under `refs/parted/` and the handover names it. The run starts at that head, and the engine records it. Then it takes in main (a merge, or a rebase where the repository takes only rebase merges). A conflict with main leaves the branch at the saved work and the prompt names the conflicting files. A moved main never makes the run start from main. A branch whose work already reached main starts from main, and the handover says so. A rebase that writes the saved commits again records the new ids on the `saved:` entry.
2. The kept files come back at their paths (`.proof/`, `.report/`, ignored files, files the screen held back), uncommitted. A run with no repository gets its kept files as its folder.
3. The prompt gets a handover, built by code with no model call. It has five parts: why the run stopped and when; what changed since; the saved commits and changed files; the names of the note files; the last message of the session (masked; a step on another machine gives its step lines). A part with nothing in it says `none`.
4. The start writes one `resumed:<run id>:<n>` entry: the saved entry it used, the head it started at before main was taken in, the handover, `how: handover`, and `holds: true` only when the saved commit is an ancestor of that head and every kept file is back. A second start of the same run from the same saved entry writes nothing again.

### The session of a cut-off step

Every agent call writes a `session:<run id>:<step>:<n>` entry when the first (init) line of its stream arrives: the session id, the machine, the account and the folder it runs in. A session that is killed leaves no result line, so this entry is the only record of its id.

A step of the ticket that starts again, in the same run or in a new one, goes on in its own session when that session is on the machine that runs the step, the preset has a resume flag (only `claude-code` has one) and no answer ended it. The call sends the resume flag with that session id and the handover only, and the `resumed` entry says `how: session` and names the session. A session that ended with an answer or a fatal stop of the session itself is not continued. A passing fault (a rate limit, an outage, a lost login) leaves it cut off. A second cut continues the same session again and writes a new `resumed` entry.

A session that does not start (another account, cleaned history, too long to continue) falls back once, in the same step, to a new session with the whole prompt and the handover. The entry keeps `how: handover` and `why` holds the reason. A step cut off before its init line has no session. A preset with no resume flag, a step on another machine and a Railway cell take the handover path and give their reason in `why`. The working steps of a design run are the exception: they go on in their session on another machine too ([parallel design runs](../design/parallel-design-runs.md#one-working-session)).

The Claude Code CLI (2.1.357) keeps a session under the folder it ran in, and it also resumes that session from another folder, so the new run keeps its own worktree folder.

A remote branch that cannot be read is a passing fault: the step waits and tries again, and it never starts from main. A saved commit that is on neither side raises one alarm that names it, and the run does not start. A saved entry with no files and no commits counts as resumed with nothing to carry.

## stops --cold

`stops --hours <n> --cold` prints one number. The goal is 0. It reads the database and changes nothing. It counts each `saved` entry in the window whose ticket started again with no `resumed` entry that names it with a handover of all five parts and either `holds: true` or a reason in `heldNot`. A start that does not bring the saved work back whole writes `heldNot`. A save with no commit of its own holds whatever its head. A proof run is no start: it carries no work. A session counts as cut only when it began before the stop. It also counts a saved entry whose stopped run left a cut-off session on its machine when the start neither continued it (`how: session`) nor gave a reason (`why`). It adds 1 when the test stop did not start again from its saved work whole in the last 24 hours. The test stop stops its throwaway run, moves main, starts the run again through the same path with no agent, and checks the commit, the kept files and the five parts. A failed check raises the same alarm as a failed save.

`stops --hours <n> --cold --list` prints one row for each cold start in the window instead of the number: the ticket, the time of its saved entry, whether that entry is `before the fix` or `after the fix` (the fix that covers what is missing: pull request 1065 for the handover and the record, pull request 1710 for saved work held or a reason given), and what is missing: `no resumed record`, `handover part missing`, `saved work not held, no reason`, or `session dropped with no reason`. The test stop's 1 has no row. `--cold` alone still prints the one number.

`stops --hours <n>` with no other flag prints a table: stops by cause, the build hours and tokens of the stopped runs, and how many stops were resumed by session, by handover, or not at all.

## stops --no-cause

`stops --no-cause` prints one number: how many stops name no cause. The goal is 0. It reads the database and changes nothing. `--hours` is the window (default 24). It reads only records made since the engine first started with this rule; that time is stored once.

The number adds four parts.

| Part | Adds |
| --- | --- |
| Cancelled with no listed cause | Each run that ended cancelled with a cause that is not on the list (`CAUSES` in `src/stage.mjs`), or none. |
| `person` with no record | Each run stored with the cause `person` that has no entry with the key `person:<run>`. |
| Blocker question on a blocker that did not fail | Each blocker question still open whose blocker has no ended run, or whose latest ended run is not `failed`. |
| Rule not yet seen | 1 until one run has been cancelled with a listed cause. |

A database it cannot read prints no number and exits 1.

## stops --canceled

`stops --canceled` prints one number: the Canceled writes and stops that the rule of `src/status-write.mjs` does not allow. The goal is 0. It reads only records made since the engine first started with this rule, in the last `--hours` (default 24).

| Part | Adds |
| --- | --- |
| Canceled write with no allowed cause | Each `status` entry for Canceled, Not planned or Duplicate with neither a person's cancel with its record (`by`) nor a listed close (`duplicate`, `superseded`, `nothing left`) whose comment was posted first. |
| Stop comment that says fatal with no fatal finding | Each `stopcomment` entry of kind `fatal` with no fatal finding on its ticket. |
| Cancelled run with no cause, ticket not parked | Each run that ended cancelled with no cause and has no `park:<run>` entry. |
| Stop with another cause | Each `stopped` stage entry whose cause is not `person`, a listed close or `failed`. |
| Rule not yet seen | 1 until one ticket stop has been recorded with its cause. |

## stops --moot-waits

`stops --moot-waits` prints one number: how many waits cannot be trusted to end. The goal is 0. It reads the database and changes nothing.

Each waiting step names its thing, typed: a `ticket`, a `question` (ticket and round of an open question that the card shows), a `pull-request` (repository and number), a `release`, a `process` (machine, and process id with start time, or job id), a `repository` or a `time`. A wait on a question, a failure, a merge or a retry also names its repository. Words stay as the reason shown and are never the thing. A wait written before this rule gets its thing from its `until` when the engine starts; one that has none runs its step once.

A ticket never waits to look again and never holds for a live check: it closes when its work merges, and the proof of its Done-when line reads what is left. A build that still ends with `"waitsFor":"look-again"` ends its step done with its reason as the result. A run that waited to look again, or held for a live check, when the engine updated ends as done at start.

While a run waits, the engine reads its thing. It reads a ticket, a question and a process on every tick. It reads a repository, a pull request and a release at most once an hour. A thing that is gone ends the wait at once: the work is saved, and the step goes on with an instruction that says what ended and how. When the repository is gone, the run ends and one question names the repository. A read that fails is not `gone`: the wait stays and the engine reads again. A thing found gone twice acts once.

The number adds four parts:

| Part | Adds |
| --- | --- |
| No typed thing | Each waiting run that names no typed thing. |
| Gone | Each waiting run whose thing has been closed, ended or gone for more than 1 hour. |
| Not read | Each waiting run whose thing has had no successful read in the last 2 hours (a `time` is never read). |
| Check idle | 1 when the engine's check of waits did not run in the last 2 hours. The check records each run, also when nothing waits. |

## stops --old-waits

`stops --old-waits` prints one number: how many waits are older than 48 hours and were not let go whole. The goal is 0. It reads the database and changes nothing.

On each tick the engine lets go a run whose ticket has waited more than 48 hours. The age counts from the ticket's first wait since a person or an outside event last changed it (his answer or note, a reopen, a pull request event). A new wait, a new look or a new run does not reset it. To let a run go, the engine saves its work (a `saved:` entry), ends the run as withdrawn with the cause `age`, and keeps the open question and its picks. The ticket stays held by that question. A wait with no question gets one question that names what it waited for, since when, and what the engine reads now, with the engine's pick. A wait that names only a time asks nothing: the engine leaves a note and the ticket starts again from its saved work. The answer starts a new run from the saved work and reaches it as the instruction the old run would have got. When the thing named changes so that the question is moot, the engine closes the question with a note (no answer in his name), and the ticket starts again.

A run that only waits for its own pull request is kept while that pull request is open with no failing check and no conflict. A closed, failing or conflicted pull request has no such exemption. A save that fails leaves the run waiting, and the next tick tries again. A ticket let go asks nothing a second time.

| Part | Adds |
| --- | --- |
| Old waits | Each waiting run older than 48 hours that was not found waiting for a healthy pull request in the last 2 hours. |
| Not whole | Each run ended by `age` with no whole `saved` entry, or with no open question, answer or closing note. |
| Not started | Each run ended by `age` whose question was answered more than 1 hour ago, that the start plan would place, with no new run. |
| Check idle | 1 when the age check did not run in the last 2 hours. |

## Where a cause comes from

- The engine's own withdrawals store `heat`, `order`, `pause`, `sign`, `blocker`, `outcome`, `waits`, `moved`, `fix`, `parked`, `settled`, `age`, or the hold code of the ticket.
- A ticket closed as Done, or cancelled by the engine's own write, ends its runs as `ended`. A renumbered ticket stores `renumbered`.
- `person` is stored only with its record: a tracker read that shows a person's move, or `POST /api/runs/:id/cancel` from a caller that is not a build session.
- `POST /api/runs/:id/cancel` takes `{ "cause": "pause" | "restart" | "order" | "heat" }` and ends the run withdrawn under it. A build session must give one.
- A cancel that still arrives with no cause stores none. It is never given a made-up cause, and this command counts it.

Back to the [README](../../README.md) · [all commands](./)
