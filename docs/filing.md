# Filing tickets

There is one way to file work the engine runs: write a filing plan, run `outcome-factory file <plan file>`, and read the
receipt. This page comes in order of value: what makes a good outcome first, the steps next, the lists to check against last.

| You want to | Read |
|---|---|
| Add one ticket to an open outcome | [The plan](#1-write-the-filing-plan), with `into` |
| File a new outcome | The rules, then [the steps](#1-write-the-filing-plan) |
| Audit, refile or unblock an existing work stream | The rules, then [the audit](#audit-an-existing-work-stream) |
| Know every plan field | [file](reference/file.md) |
| Know what the engine does with a ticket after that | [What the engine does with tickets](reference/ticket-engine.md) |

## The principles

1. **One number against a limit.** Each line is a live number that anyone can read and that can turn bad.
2. **Something makes the number.** Name the job, what starts it, and what it needs. Check that all of it exists.
3. **Drive it, do not wait for it.** A drill or a replay on a clock makes its own cases.
4. **The smallest count that shows the fault.** More cases only make the answer late.
5. **Say what is missing.** A number that is not there yet names what it waits for, in one sentence.
6. **"It runs" and "its results are right" are two outcomes.** One must not hold the other open.
7. **Wait only for a true need.** All other tickets start at once.
8. **Look, do not remember.** Run the command, read the log, open the setting. Say what you did not check.
9. **Ask the owner only what is the owner's:** money, client data, secrets, a new name or look, a looser limit. Decide the rest and record it.
10. **Filed is not working.** Watch the first reading of every line.

**Which rule wins.** A refusal by the filing door always stands. After that, the owner's own ruling about this outcome wins over
this guide: write it under `Rulings` with its date. Where two rules here differ, a rule of "A proof a person can read" wins. A
ruling that asks for something the door refuses goes back to the owner as one question, with the choice you suggest.

## Proofs

- **Every line has a proof or a reason.** Give each line a typed proof in `outcome.proofs`, or one sentence in `outcome.reasons` (at
  most 200 characters) that says what settles it with no proof. The door refuses a line with neither.
- **Proof or reason: three questions, in this order.**
  1. **Does the line need a proof?** Ask if the claim could still be false after its tickets merged and passed their tests and
     review. If not, give a reason that names what settles it. A screen that matches its design, a feature its tests cover, a
     one-time move, a release and the owner's pick need no proof.
  2. **What live thing can code count?** Count real cases or things left, as they happen. When nothing records the cases yet, a
     ticket of the line writes one record for each case. The proof counts those records, and reads 0 until then.
  3. **Can nothing be counted?** Then ask a yes or no question once a day, or on an event. A clock faster than a day holds such a
     proof until its tickets are done. A time window comes last.

  | The line says | Give it |
  |---|---|
  | The page matches the design you picked | A reason: the design review settles it |
  | Old repositories are archived | A count: old repositories still open or still used |
  | Updates reach your app within half an hour | An age: how late the slowest of the newest 10 updates was; passes at 30 minutes or less |
  | A judge finds the pilot report complete | A yes or no question, once a day |

- **A proof a person can read.** The card shows "Goal: <number> <measure>", then one cell for each check with the number it read.

  *The number*
  - One number against a limit, read fresh at each check. Three shapes cover most lines: the things wrong now ("0 review findings open", at most 0), the things right now out of a fixed total ("10 of 10 jobs ran on time", at least 10), or an age ("the newest backup is at most 4 hours old").
  - No holds. A line never waits for a count of days or runs in a row. The engine keeps reading a met line until its outcome closes, and its chart shows a later fault. Where a quiet stretch is itself the claim, write it as a number that climbs and falls to 0 at a fault ("at least 3 days since the last fault"), never as "0 faults, held for 3 days".
  - The number each check reads is the very thing `measure` names. A new outcome's proof with no `measure` is refused.
  - Count one kind of thing. Never add different faults into one number, and never print 0 or 1 for a yes or no: when the claim is a person's or a judge's yes, use `"yes"` or a reason, not a number.
  - Prefer a count that moves (files left, machines ready) to `"yes"`. A target that is always true, such as 0 or more, is refused.
  - Time stays only where time is the claim, such as "under 5 seconds" or "on time". Count cases, not time.
  - A total that grows counts from a named start ("N items since the fix"), and a miss after it still shows: count the misses, or the passes of the newest N. A window such as "this week" resets and hides the progress.

  *The cases*
  - Use the smallest count that would show the fault, sized by how often the case happens. Work out how long it takes at the real rate and say so when the proof is proposed. For a job that runs weekly or less often, use a small count: 4 by default. A count of 100 needs a reason in the text.
  - Drive it, do not wait for it. A drill or a replay on a clock makes its own cases, so the number moves the day it is built. Say how many past cases exist and which are skipped, with the reason for each. If fewer than the target can be replayed, the proof stops and says so; it never pads the count.
  - A rare event: when the case is an emergency or needs a stranger, count a harmless planted case that runs on a clock, together with the real ones. Leave out a real case the system could not have acted on. When no case can be planted, count the state that makes the fault possible.
  - The source keeps each case: before you ask for a number of cases, check that the source keeps every case and not only the latest one.
  - A span the count already implies is not a second condition. N checks that run every H hours take N times H hours, so do not also ask for that many days.

  *The source*
  - Name the rows. When the number counts named things (jobs, tables, areas, checks), the source prints JSON `{ "value": <number>, "items": [{ "name": "<thing>", "ok": true | false }] }`, the proof reads the number with `"select": "field:value"` and gives `"items": { "path": "items", "name": "name", "ok": "ok" }`. The panel then shows which ones failed under the chart.
  - Say what it needs. Until the cases have run, the command exits with an error whose text is one sentence of the form `only <n> of <m> <things> have <run> yet`, for example `only 0 of 3 failure drills have run yet`. The engine reads that wording as waiting, not as a fault, files no fix for it while the number rises, and the panel shows the sentence as a note. Ten minutes after the line's last ticket closes, the outcome review checks that the number can arrive, and files what is missing. Any other error is a fault, and the filing door refuses it.
  - Unread is never 0: a command exits with an error when it cannot read its source, when a search hits its result limit (1,000 on GitHub), when the script or report it needs is not there, or when most of the things it adds up are not measured yet. Correct an old proof that prints 0 for a missing source.
  - One live source for one system. When several lines read numbers from the same running system, one ticket makes that system publish a small status file every few minutes (`{ "writtenAt": <time>, "lines": { "<name>": { "value", "items" } } }`), each line's command reads its own name from it on a 5-minute clock, and the command errors when the file is older than 3 of its periods. The file also says why a number is missing. Name the number in the sentence under the line, so the ticket that builds it knows what to publish.
  - The ticket that builds the number closes when its code merges, and nothing holds it open to see the number. So its Done when says two things a test can show: the job writes the number to the published source, and the job starts by itself after the merge. The line's proof then checks that the number arrived.
  - Never ask for a part whose own proof needs a second proof layer, such as a release that must itself be tested before the part that uses it. Merge the two, or drop the part.

  *The first day*
  - A new proof reads not met, or waiting, on the day it is filed. A proof that counts faults would pass when nothing has happened, so it says what it needs (above) until its cases have run. A replay may read met at once: plant one false case first and see it read not met.
  - The whole claim: a proof never reads met while any part of its line is still false. Before you file it, try it with each part false in turn; it must read not met each time.
  - A proof measures from the day it is filed. It never waits for a merge, a ticket or a release. The one exception is judged text on a clock faster than a day: the engine reads it only when its tickets are done.

  | Poor | Good |
  |---|---|
  | "yes", the tool has its new name everywhere | 0 files still use the old name |
  | 0 faults, held for 3 days | 0 of 50 planted pushes leak something private, planted again every 4 hours |
  | 0, where the command prints failed parts plus stale machines | 4 of 4 machines refuse every planted leak |
  | 0 missed weeks, where no round has run yet | 4 of the newest 4 weekly rounds finished on time |
  | 0 unanswered emergencies, where none has happened | The slowest of the newest 4 planted harmless emergencies was answered within 10 minutes |

- **The typed proof.** `{ measure, target, window, trigger, source, readOn }`, stored on the outcome's line, never on a ticket:

  | Field | Give it |
  |---|---|
  | `measure` | Plain words for what the number counts |
  | `target` | `{ comparison, number, unit }`, or `"yes"` for judged text. The unit is `count`, `percent`, `seconds`, `minutes`, `hours`, `days`, `bytes` or `dollars`: print a size in bytes, never megabytes stored as a count |
  | `window` | `null`. A window of time is only for a watch-only line |
  | `trigger` | A clock: every 5 minutes for one small file or one call, 15 minutes or slower when a read makes many calls. An event only for judged text |
  | `source` | A type with each of its fields filled, and a `select` that takes the number |
  | `items` | Where the named rows are in the JSON |
  | `readOn` | `"anywhere"`, `"engine Mac"`, or a machine of `filing.machines` |

  The source types, selectors and events are in [the API](api.md).

## Lines and tickets

- **The outcome.** Title it `Parent: <what is true when it is done>`. The goal is one or two sentences.
- **Its lines.** Each line is a step on the card. Its title is the proof in words, and its detail is the full sentence. A line only a
  later outcome's ticket could meet belongs on that later outcome. Eight rules:
  1. **The title is the proof.** It says the number and the limit, in 2 to 16 words: "0 of 50 planted pushes are blocked wrongly".
  2. **One finish.** The lines of an outcome lead to one finish and stand in the order they happen, each with an After row for the lines it
     waits for. Outcomes that wait on each other for the same finish are one outcome. Work that does not hold that finish is another outcome.
  3. **The smallest count that shows the fault.** The detail names the cases it must include: 20 pushes, with merges among them.
  4. **A miss shows at the next check.** It restarts no count of cases; only a number of days since the last fault falls to 0. A weaker result, such as a slow push, gets its own line or none.
  5. **Every ticket moves the number.** A ticket that cannot move the number of its line gets its own line.
  6. **What the line does not check.** The detail names what the line covers and, for a neighbour that covers the rest, the line that does. "Old jobs start from the new folder" does not say the old code is gone; another line says that. Put a line where the thing it needs exists: a check on a copy of a system comes after the copy is made.
  7. **The detail reads "Does X. Passes at Y."** Two short sentences, about 45 words at most. The first says what the line runs or reads, and names each thing by what it is ("each contact card in the card cache", "the newest backup"), never "each card" or "the report". The second gives the limit. The goal under it (the proof's `measure`) names what is counted: "fully tagged contact cards", not "cards".
  8. **A new reader understands it.** No insider word, command, path or ticket id. Write "a fresh Mac", not "a clean machine". Your pick or approval
     says so: "You approved the site".
- **Its tickets.** Every line has at least one ticket, and a ticket serves one line and one repository: split anything else. Write
  an order as a `blockers` entry, never as a sentence in the text. Before filing, look for an open ticket that already does the work.
- <a id="waits"></a>**Waits.** A ticket waits on another only for a true need: it cannot be built, tested and merged first, because it
  needs the other's code, data or running service, or because both change the same files. An order you prefer is no need. A ticket
  that deletes or unloads waits for the step that proves it safe. A ticket never names an outcome its own outcome already waits
  for: that wait holds it. After you write the waits, count the tickets that can start at once, and ask of each other one why it cannot.

## Split the work into outcomes

Work on one running system falls into these kinds. Give each kind its own outcome when it has lines, and leave out a kind that has none.

| Kind | It holds | It waits for |
|---|---|---|
| Build | What must be true for the system to run: jobs on time, fresh data, a backup that restores, nothing acts while switched off | Nothing, or the Build before it |
| Code quality | Faults a scan of the code counts, each at 0. It sits inside its Build | Nothing |
| Monitor | Whether the results are right: replays and drills on a clock, compared with a known answer | Its Build |
| Next Build | The same system in its next place, for example a server | The first Build |
| Remove | The old system is gone and the new one does not need it | Every Build and Monitor before it |

- Ask of each line: "Must this be true for the system to run, or does it judge what the system produces?" The first is Build, the
  second is Monitor. The state of a repository or a site counts as Build. A comparison with the old system in a Build line keeps the Build open for as long as the results differ.
- A repeating drill belongs in Monitor. One pass that shows the part works belongs in Build.
- Put the wait on the outcome, once. Its tickets then start together when it ends.
- A deletion waits for the lines that prove it safe.

## Check that the number can arrive

The filing check reads the shape of a plan. It cannot tell that a number will never come. Answer these for each line before you
file, by looking and not from memory.

| Ask | The fault it stops |
|---|---|
| What makes the number: which job, on which machine, writing where? | A line waits for a number that nothing writes. |
| What starts that job, and what runs it again? A proof check only reads. It never starts a drill. | A drill ran once at install, passed, and never ran again. |
| Does the job have all it needs there: each key and setting by name, credit, the channel it posts to, access to the machine? Check that they exist. Never print a value. | A drill failed at every start because one setting was missing, and the line only said "waiting". |
| Does the job publish why it failed? | The cause sat in a log on one machine. |
| Can the limit be reached? Compare it with each timer, delay and schedule in the system. | A line asked for an alert within 5 minutes. The alarm waits 10 minutes before it speaks. |
| Does starting the job by hand change the number? A count of runs on time reads a hand start as a late run. | A test run made the line worse. |
| Does a new release, or any other event, make the old readings void? Say what reads them again, and when. | A line passed, then a release made half its readings void and the board still showed a pass. |
| Does the source make cases fast enough? Work out the days to the target at the real rate. | 10,000 cases at 30 a day take most of a year. |

A gap you find is a ticket on that line, before the ticket that needs it. A gap only the owner can close (money, a secret, a
setting only the owner can choose) is one question to the owner, now and not after the line has stood still.

## Audit an existing work stream

Do these steps in order. Steps 1 to 3 only read, and a read-only audit stops at a proposal after step 8. The result of the audit is a stream where each line is true, moving, or says
what it needs.

1. **Read what is there.** List every outcome of the stream that has not ended (and each ended one that still has an open line), its lines, its tickets with their waits, and the newest reading
   of each proof. Read the owner's rulings in each text. Read the latest
   main of each repository, through `gh api` when you may not fetch.
2. **Look at the running system.** Say where it runs, which of its jobs ran last and when, and what each job's log says. Use the
   access you have before you call something out of reach.
3. **Find why each line stands still.** Give each unmet line one cause, seen and not guessed: nothing makes its number, the job
   that makes it fails, the job never starts, the source is wrong, the limit cannot be reached, the work is not built, its
   ticket waits on something it does not need, its work stream is off, or its ticket is ready and never starts. Run each proof's
   command yourself, once, and check that the script or file it reads is there: a command whose source is missing must not print 0.
4. **Restructure.** [Split the work](#split-the-work-into-outcomes). Move each line to the outcome it belongs to. Fold in lines that
   say the same thing.
5. **Rewrite the lines** by the rules above, and try each one with [Check that the number can arrive](#check-that-the-number-can-arrive).
6. **Rewrite the tickets to match.** Each ticket names the number of its line and where it is published. A ticket that still names an
   old source builds the wrong thing. When the work already happened outside its ticket, rewrite the ticket around what is left.
7. **Tie every ticket to a line.** Cancel a ticket only when its work is done or another ticket covers it, and name that ticket. A
   ticket or outcome in the stage `stopped` is over and needs no tie. Withdraw an open question to the owner that no longer fits.
8. **Free the waits** that are not [true needs](#waits).
9. **Run the check** on every outcome: `node scripts/check-filing.mjs <outcome id>`, from a current checkout of this repository.
10. **Start what can start, then watch.** Run the waiting drill once where that is safe, and
    [watch the first readings](#watch-the-first-readings). Never mark a line met yourself.

Report one table with a row for each line and no empty cell. Write "not checked" where you did not look.

| Line, with its number and limit | It read before | What makes the number, and what starts that | Keys, credit and access it needs: there or missing | The limit against the system's own timers and the real rate | The named rows | It reads now, or needs next |
|---|---|---|---|---|---|---|

## 1. Write the filing plan

<!-- example:plan -->
```json
{
  "key": "waits-are-visible",
  "outcome": {
    "title": "Parent: you see why a ticket is not running",
    "goal": "You see why a ticket is not running without opening it.",
    "lines": [
      { "title": "Waits are visible", "detail": "A ticket held by a blocker shows what it waits on." },
      { "title": "Questions are named", "detail": "A ticket waiting on you shows its question." }
    ],
    "reasons": [
      { "line": 1, "reason": "A test of the wire shows a blocked ticket names its blocker." },
      { "line": 2, "reason": "A test of the card shows the open question." }
    ]
  },
  "tickets": [
    { "key": "wire", "title": "Draw the wait wire", "repo": "app", "line": 1,
      "body": "Today a blocked ticket looks like any queued one.\n\n## Change\n\nDraw a wire from the blocker to the waiting ticket.",
      "done": ["A blocked ticket shows what it waits on, with a test that fails without the change."] },
    { "key": "question", "title": "Show the open question", "repo": "app", "line": 2, "blockers": ["wire"],
      "body": "Today a ticket waiting on you shows only its state.",
      "done": ["A ticket waiting on you shows its question, with a test that fails without the change."] }
  ],
  "fates": [{ "outcome": "OSS-12", "fate": "keep" }]
}
```

- **Into an open outcome.** Send `"into": "<outcome id>"` in place of `outcome` and `fates`; `line` counts that outcome's lines from 1.
  A rerun fix names its line by key (`lineKey`, or the key at the end of its title). A line a reused outcome gains needs a ticket that names it. Small fixes go this way into the Nit fixes outcome.
- **Fates.** Give a row for each open outcome of the work stream that this one touches: `blocks` (this one waits on it) or `waits` (it waits
  on this one). The receipt lists every other one as kept: read that list for an outcome to wait on or fold in.
- **Its sections.** Put what the owner decided, in their words and with the date, under `Rulings`, and the facts you found under `Looked up`.
- **Its job.** A ticket whose text asks a person to pick or approve a look takes the design job. `Restores: <the approved look or rule>`
  keeps a small fix on the default job. A `job:` label settles it. A ticket that needs a signed-in browser says so in [`browser`](reference/browser.md).
- **An outcome that only runs a schedule.** An audit outcome has no ticket of its own: its schedule makes them. File it with
  `"tickets": []`, and give every line a proof with `"watchOnly": true` and a clock trigger. Name each outcome it waits for as `blocks`.

<!-- example:schedule -->
```json
{ "key": "weekly-audit",
  "outcome": { "title": "Parent: the weekly audit runs", "goal": "The audit runs each week and files its own rounds.",
    "lines": ["A round is filed\nOne round is filed each week."],
    "proofs": [{ "line": 1, "proof": { "measure": "a round is filed each week", "target": { "comparison": ">=", "number": 1, "unit": "count" },
      "window": { "count": 7, "unit": "days", "reason": "one round each week" }, "trigger": { "type": "clock", "every": 7, "unit": "days" },
      "source": { "type": "metric", "provider": "posthog", "name": "weekly rounds", "select": "field:count" }, "readOn": "anywhere", "watchOnly": true } }] },
  "tickets": [],
  "fates": [{ "outcome": "O-41", "fate": "blocks" }] }
```

Before a reviewer reads the outcome, its text can be checked alone: `node scripts/check-filing.mjs --draft <file>` (`-` reads
stdin). It names a line title that is too long or too short, a line with no sentence under it, each
fault of the typed proofs in a fenced ` ```proofs ` block (the JSON list the plan's `outcome.proofs` takes, read by the same rule)
and, for each `repo:` label the text names, a label the team lacks or a repository the engine does not run.

<!-- example:outcome -->
````markdown
You see why a ticket is not running without opening it.

## Done when

- [ ] Waits are visible
      A ticket held by a blocker shows what it waits on.
- [ ] Questions are named
      A ticket waiting on you shows its question.

```reasons
[{ "line": 1, "reason": "A test of the wire shows a blocked ticket names its blocker." },
 { "line": 2, "reason": "A test of the card shows the open question." }]
```
````

## 2. Run the command

```bash
outcome-factory file plan.json
```

A plan that fails the check writes nothing: the command prints each fault and exits 1. Fix the plan and run it again. The
same plan sent again files nothing twice, so a run that a tracker error stopped part way is finished by running it again.

The door also tries the plan before it writes. It reads each new proof once and refuses one that ends in an error with no waiting
sentence. It refuses a time window that is not on a watch-only line, and a ticket that names an outcome its own outcome already
waits for. It prints a note for a proof that reads met already, and for a counted list that names no rows. It cannot judge the
split, a limit nobody can reach, or a job that has no key: those are yours to check, above.

## 3. Read the receipt

```text
done  outcome OSS-40  team OSS  Parent: you see why a ticket is not running
done  ticket OSS-41  line 1  app  Draw the wait wire
done  ticket OSS-42  line 2  app  Show the open question  (waits on OSS-41)
reason  line 1  Waits are visible  filed with a reason, no proof: A test of the wire shows a blocked ticket names its blocker.
reason  line 2  Questions are named  filed with a reason, no proof: A test of the card shows the open question.
done  fate OSS-12 keep
done  fate OSS-15 keep (by default: the plan names no fate)
first ticket OSS-41 waits on nothing
```

Say the work is filed only from a receipt with every row `done`. A row `not done` is not filed: run the same plan again.

## Watch the first readings

A receipt says the work is filed. It does not say the proofs work. Within the first two clocks of each new or changed proof, read
what it read, and write one row for each line: the value, or the sentence it waits on, or the error.

- **An error** is yours to fix now, in the source or in the ticket.
- **Waiting** needs a name for the ticket or the job that ends the wait. With no name, a ticket is missing.
- **A number that does not move** after its job ran means the source is wrong.
- **Start a job, never a verdict.** You may run a waiting drill once when it changes nothing real. Then the line's own clock reads it. Never mark a line met.

## Change a filed line

- **Its words.** Edit the outcome's text in the tracker. Keep the key in brackets at the end of the title: the line keeps its history
  by that key. The line then reads open until its next check.
- **Its proof.** Save it through the engine ([the API](api.md), "proof"). Anyone may tighten a proof. Only the owner loosens one: a limit
  easier to meet, a new unit, a window taken off, or words that ask for less ("10 of the newest 10" in place of "10 in a row"). When you cannot tell, it is looser. Ask once, with the list of lines, what each reads today and the new limit.
- **To another outcome.** Add the line with its key there, save its proof on it, and give it a ticket. Then take it out of the first text. Write the move under `Rulings` in both.
- **Taken out.** Delete it from the text and say why under `Rulings`. Its tickets need a new line or an end: read them after.
- **After any of these:** the numbers of the later lines may shift, so read again which line each ticket serves. Correct each ticket that
  names the old number, limit or source. Then run the check again.

## Check the plan against these lists

Read both lists before a reviewer reads the plan. Each row comes from a real plan that went wrong.

### What a ticket says about speed, tests and causes

| Area | Rule | The fault it stops |
|---|---|---|
| Speed | Time at least five starts, on one machine and the same data. Give each number, the median and the worst. | One run said 6.0 s. Five gave 2.3 to 9.1 s, median 4.6 s. |
| Speed | Split the time into its parts before you say where it goes, and note which part changes with the machine's load. | The ticket blamed the page. The part that swung was the read. |
| Speed | Compare two ways in turn (A, B, B, A) with the same number of runs, and compare each part. | One run said a setting did not help. It cut one part by about a quarter. |
| Speed | A speed line in Done when names the data, the starting state, the number of runs and the statistic. Before and after use the same method. | A before from live data and an after from a small sample pass with no real gain. |
| Tests | Time a page in a browser that draws frames. Headless Chrome does. A hidden pane or a background tab may not. | The page looked empty for 3 s. The true gap was 1.4 s. |
| Tests | Start each run with a fresh profile. What an earlier test saved is a case of its own, never the baseline. | The second test opened on a workstream that only the first test had. |
| Tests | Read live data through a door that refuses writes. Never print a file that holds a key. Stop what you started. | A test changes the live board, or a key lands in a log. |
| Rigor | Mark each cause as seen in a run, read in the code, or a guess. | A builder takes a guess for a fact. |
| Rigor | Try the fault a second way before you file it. | A fault of the test is filed as a fault of the product. |
| Proofs | One ticket's number does not prove a broad line, such as one that holds small fixes. Put the check in the ticket's Done when. | The line reads met while its other parts are false. |
| After | When a filed fact is wrong, correct the ticket at once and say at its top what changed. The new text reaches a running build. | The build aims at the wrong part. |

### Faults the filing check does not find

| Area | Rule | The fault it stops |
|---|---|---|
| Proofs | The first ticket of the chain stores what a proof counts. | A ticket could not close until a later ticket, which waited on it, stored the record. |
| Proofs | A count of runs on "the code people use" names the list of files that make that code. Only runs made since the last change to one of them count, so keep the list and the count small. | Each ticket picks its own list, and an old pass stands for new code. |
| Proofs | Say what is left out of the count: a test session, a closed object, a person who left early. | Test traffic fills the count. |
| Proofs | When two kinds must both work, name both in `measure`, and count one kind only as far as the other. | 40 good cases of one kind hide a broken second kind. |
| Proofs | Code checks numbers, times, names and states. A second session checks every other statement against the record. | A reply with right numbers and a false cause passes. |
| Proofs | A command that a ticket still has to build may be a source. Until it works it ends with the waiting sentence ("only 0 of 1 reports have run yet"), so the line reads waiting. | A line gets a weak reason because its command is not there yet. |
| Proofs | Keep each present command that another outcome's proof reads. | A rename breaks the proof of another outcome. |
| Rigor | Each miss has a way to its fix. A build files no ticket, so a job files the miss through the ticket door, or the result lists it as an open part with its repository. | The proof finds a fault that nobody repairs. |
| Rigor | A limit on paid replies or runs says what happens at the limit and after a later change. | The job stops for good and its line can never be met. |
| Rigor | A last review and the runs before it pass on the same version. | A fix from the review makes the runs old, or a fix from a run makes the review old. |
| Rigor | A reason that names a review has a ticket that runs it, with a reviewer who did not build the work. | The builder's own pictures close the line. |
| Tests | Code builds the list of cases from the contract where it can. A missing test, a skipped test and a pass on the second try each count as not passed. | A new action ships with no test and the check stays green. |
| Tests | A result names the commit of each repository it tested. | A change in the engine breaks the app and the old result still reads 0. |
| Tests | A case that stops or breaks the engine runs against a second engine with its own empty board. | A test run stops the live engine. |
| Order | An After row names each line that this line waits for, and no other. It only orders the card: `blockers` hold the tickets. | The card shows a wait that is not real, or hides one that is. |
| Speed | Give the reviewer the tickets with the outcome. Ask for at most 12 faults, then 6, then 3, each with its exact new text. | Deadlocks between tickets show only when the tickets are there. |
| Files | Put each file a ticket uses on a branch of a private repository (a page as a zip: an agent gets only the first 20,000 characters of a text file in its prompt), and name the branch and the folder in the ticket. Never attach a file in the tracker, and never put it on a public repository: the filing door and the filing hook refuse a new ticket that links a tracker attachment. A file that still gets into the tracker, or that the owner adds in the app, the engine takes along itself. | The builder never sees the design, or the job runs only on the engine machine. |
| After | Read each filed ticket again and compare its text, line, blockers and files with the plan. | The receipt shows that a ticket exists, not that it says the right thing. |

### Findings of a design audit

- One ticket for each root cause. File the fewest tickets, with no duplicates.
- A shared part that is wrong on many screens is one ticket that lists every screen.
- Several faults on one screen are one ticket for that screen.
- Small leftovers are one ticket for each audit.
- Every ticket has a picture and the lines `Screen:`, `State:`, `Width:` and `Right:` (what right looks like).
