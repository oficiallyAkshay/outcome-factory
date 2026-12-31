# Filing tickets

There is one way to file work the engine runs: write a filing plan, run `outcome-factory file <plan file>`, and read the
receipt. The engine checks the whole plan before any write, files the outcome and every ticket on its line, and prints one row
for each part ([file](reference/file.md)).

## Before you write: measure what the ticket will say

A ticket's numbers become its target, and its causes steer the build. These rules come from one ticket about a slow page: its first
text gave one timing, taken in a hidden browser, and put most of the wait in the wrong part.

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
| Proofs | Look first for real use that is already recorded. When nothing records what the ticket promises, the ticket adds the record. | The target is met in a test, and nobody can tell from real use. |
| Proofs | One ticket's number does not prove a broad line, such as one that holds small fixes. Put the check in the ticket's Done when. | The line reads met while its other parts are false. |
| After | When a filed fact is wrong, correct the ticket at once and say at its top what changed. The new text reaches a running build. | The build aims at the wrong part. |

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

- **The outcome.** Title it `Parent: <what is true when it is done>`. The goal is one or two sentences.
- **Its lines.** Each line is a step on the card. Its title is the proof in words, and its detail is the full sentence. A line only a
  later outcome's ticket could meet belongs on that later outcome. Eight rules:
  1. **The title is the proof.** It names the claim and its target, in 2 to 16 words: "Blocks nothing wrong on 100 real pushes". The card adds only the count.
  2. **One finish.** The lines of an outcome lead to one finish and stand in the order they happen, each with an After row for the lines it
     waits for. Outcomes that wait on each other for the same finish are one outcome. Work that does not hold that finish is another outcome.
  3. **The smallest count that shows the fault.** The detail names the cases it must include: 100 pushes, with merges among them.
  4. **What a miss does.** The detail says it. A real fault, such as a wrong block, sets the count back to 0. A weaker result, such as a
     slow push, adds nothing and resets nothing.
  5. **Every ticket moves the count.** A ticket that cannot move the count of its line gets its own line.
  7. **What the line does not check.** The detail names what the line covers and, for a neighbour that covers the rest, the line that does. "Old jobs start from the new folder" does not say the old code is gone; another line says that. Put a line where the thing it needs exists: a check on a copy of a system comes after the copy is made.
  8. **The detail reads "Does X. Passes when Y."** Two short sentences, about 45 words at most. The first says what the line runs or reads, and names each thing by what it is ("each contact card in the card cache", "the status report written every 4 hours to the daily report file"), never "each card" or "the report". The second says what counts and how many. A clause on what a miss does stays only when a miss restarts the count. The detail never repeats the title, and the goal under it (the proof's `measure`) names what is counted: "fully tagged contact cards", not "cards".
  6. **A new reader understands it.** No insider word, command, path or ticket id. Write "a fresh Mac", not "a clean machine". Your pick or approval
     says so: "You approved the site".
- **Its sections.** `outcome.sections` is a list of `{ "title", "text" }`, such as `Rulings` (what the owner decided, in their words)
  and `Looked up` (facts found). The door writes each one whole after the Done when list and before `Other outcomes`. A title of
  `Done when` or `Other outcomes` is a fault. A plan with `into` takes none. A field the plan does not know (at the plan, `outcome`,
  a ticket or a fate) is a fault that names it: nothing is filed, so no ruling is dropped in silence.
- **Its tickets.** Every line has at least one ticket, and every ticket serves exactly one line (`line`, 1 is the first). One
  ticket, one repository (`repo`, a key of `adapters.repos` in the config, or the GitHub name of one repository, which the engine turns into its key), one line: split anything else. A name that is no key and matches no single GitHub name is refused with the known keys. Order is a
  `blockers` entry (the key of a ticket in the plan, or the id of an open ticket), never a sentence in the text. Two tickets
  that touch the same code are linked. A link joins two tickets of one outcome, or two outcomes: a ticket that waits on a
  ticket of another outcome is refused, and the fault names the outcome link to use. The fix outcome (`filing.alarms.under`) never
  takes an outcome link, and the fault says to put the ticket in the outcome that needs it. Before filing, look for an open ticket
  that already does the work. An outcome with a line no ticket serves starts nothing: the engine never writes an outcome's
  first tickets, and a ticket the engine files itself never counts toward a line.
- **An outcome that only runs a schedule.** An audit outcome has no ticket of its own: its schedule makes them. File it with
  `"tickets": []`, and give every line a proof with `"watchOnly": true` and a clock trigger. The plan's `fates` name each
  outcome it waits for as `blocks`: the wait is written in the same step that makes the outcome, so nothing starts before it.
  A plan with no ticket and a line without such a proof is refused as before.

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

- **Its work stream.** The tickets' repositories pick the work stream: the one whose repositories hold them all. `stream`
  in the outcome picks one by its id instead. A work stream that is off is refused before anything is written, and the fault names the
  live work streams; `"allowOff": true` in the plan (`outcome-factory file --allow-off`) files there on purpose.
- **Its team.** A new outcome with no parent, and all its tickets, go in the tracker team that holds most of its work
  stream's open outcomes (its closed outcomes when none is open). A work stream with no outcome yet uses the first team of the tracker settings. A plan with `into` or
  `outcome.parent` keeps that ticket's team. The labels the check reads are that team's, and the receipt names the team.
- **Into an open outcome.** To add tickets to an outcome that exists, send `"into": "<outcome id>"` in place of `outcome` and `fates`. The tickets
  go under that outcome, in its team, by the same rules; `line` counts the outcome's Done-when lines (1 is the first), and a ticket's
  title ends with its line's key. A rerun fix names its line by key (`lineKey`, or the key at the end of its title) and by number. The door
  refuses a ticket whose key names another line than its number, a key no line has, and a ticket whose title fits another open line better, and says which line the title fits. A line a reused outcome gains needs a ticket that names it, or the filing is refused. Small fixes go this way into the Nit fixes outcome.
- **Fates.** Give a `fates` row only for another open outcome of that work stream that the new outcome touches: `blocks` (the
  new outcome waits on it) or `waits` (it waits on the new outcome). Every open outcome the plan names no fate for is kept (no
  link), and the receipt lists each one as `keep (by default: the plan names no fate)`: read that list for an outcome the plan
  should wait on or fold in. The door writes one `keep` row for each of them, named or kept by default, under an
  `Other outcomes` heading in the outcome's text, so the filed outcome has a fate for each at once. The filing check asks a fate only
  for the outcomes that were open when this one was filed, so an outcome filed later never fails an earlier one. The draft check
  (`--draft`) reads fates by the same rule, so `draft: ok` leaves no fate fault. The check reads a row
  whose id the tracker turned into a link the same as a bare id.
- **Where it goes.** `into` names an open outcome (not a question, a work ticket, or a closed, cancelled or failed outcome).
  `outcome.parent` names an open ticket. A blocker is an open ticket, or one that failed and still holds. Each rule is checked
  before any write, and the fault says which rule failed.
  **One bucket for each audit.** A round holds one open fix outcome for each audit. A plan with `outcome.parent` set to a round that holds an
  open outcome goes into that outcome, with no `into` and no new title: the door places it. A plan that holds lines of its own adds them to
  that outcome, numbered after its lines, with their proofs or reasons; a plan line that says what an open line says (the same title or the same proof source and select) is not added again, and its tickets serve that line. A plan with `into` and lines is
  placed the same way. A round with several open outcomes (older boards) places the plan in the oldest.
  The same plan sent again is placed in the same outcome.
  **Duplicates and root causes** are the audit's own work, told in its prompt (the audit shape): it reads the open and just-finished tickets of its repository with their bodies, files no finding that a ticket covers, and groups the rest by root cause. The door checks no meaning. The prompt of every audit lists those tickets, and of a rerun also the open fix outcomes its round holds, with their lines that have no ticket.
- **Every line has a proof or a reason.** A new outcome gives each line a typed proof in `outcome.proofs`, or a short reason in
  `outcome.reasons` (one `{ "line": <its number>, "reason": "<one sentence, at most 200 characters>" }` each) that says
  what settles it with no proof. The plan check, the filing door, a goal, the planner and the draft check (a fenced ` ```reasons ` block)
  refuse a line with neither, and the fault names the line and both ways to fix it. The engine does not guess from a line's words
  which one it needs, and it adds no proof to an outcome filed before this rule. The receipt lists each line filed with a reason
  in place of a proof. `outcome-factory proof audit` lists each open line of an open outcome that has neither.
  A new proof also gives `measure` and a target a value can miss: a proof with no `measure`, or one such as "at least 0 count", is refused at the filing door, as is one a review adds. A stored proof is not refused for it until it changes. `outcome-factory proof audit --standard` lists the stored ones that break a rule.
- **A review's plan.** A plan a review files (verdict `files`, `schemas/plan.json`) takes `reasons` on an outcome head, one
  `{ "line": <its number in the head's `lines`>, "reason": "<one sentence, at most 200 characters>" }` each, the same form as the filing door,
  and `proofs` as before. The engine stores each reason with the proofs. A bad reason (an unknown line, an empty or too long reason, a
  second reason for one line) sends the plan back once with the fault. A line with neither is still filed, so no weekly round stops;
  the note on the filed outcome names each such line.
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
  | Updates reach your app within half an hour | A count: of the newest 50 updates, those that arrived late; passes at 0 |
  | One real pilot round worked | A yes or no question, once a day |
- **Proofs.** A line that merged code alone cannot prove gets a typed proof in `outcome.proofs`: one `{ "line": <its number>,
  "proof": {...} }` each; nothing in the line's text is read as a proof. The engine writes it on the line
  through its one proof writer, the same one the planner and a review use. Store it on the outcome, never on a work ticket: a proof sent to a work ticket stores nothing. A proof is `{ target, window, trigger, source, readOn }`:
  `target` is `"yes"` or `{ comparison, number, unit }`; `window` is `null` (one check-in meets it, the default) or
  `{ count, unit, reason }`, and a window always gives its reason; `trigger` is a clock (every 15 minutes or faster for a source
  code reads, every hour when it calls GitHub) or, for a judged-text source, an event the engine hears (`{ "type": "event", "event": "pr-merged" }`); `source` is a type with
  each of its fields filled (a pull request's `repo` and `number`, a file's `path` and `read`, and so on); `readOn` is
  `"anywhere"`, or a named machine for a file or command source: `"engine Mac"`, the Mac the engine runs on, which is always a
  machine, or one of the engine's settings (`filing.machines`). A proof with a missing
  field, a source whose fields are not filled, a machine the engine does not know, or a window with no reason is refused, and the
  fault names the field. A new or changed `judged-text` source takes the target `"yes"`: a number target is read by code from a typed source
  (a command, a file, a pull request and so on), so every door refuses a judged-text proof with a number target and names those sources. An old
  proof of that shape that is saved again unchanged passes.
- **A proof a person can read.** The card shows "Goal: <number> <measure>", then one cell for each check with the number it read.
  - The number each check reads is the very thing `measure` names. A new outcome's proof with no `measure` is refused.
  - Count one kind of thing. Never add different faults into one number, and never print 0 or 1 for a yes or no.
  - Prefer a count that moves (files left, machines ready) to `"yes"`. A target that is always true, such as 0 or more, is refused.
  - Use the smallest count that would show the fault, sized by how often the case happens. Work out how long it takes at the real rate and say so when the proof is proposed. For a job that runs weekly or less often, use a small count: 4 by default, never 50. Replay recorded cases when live ones are few.
  - One number against a limit, read fresh at each check. Three shapes cover most lines: the things wrong now ("0 review findings open", at most 0), the things right now out of a fixed total ("10 of 10 jobs ran on time", at least 10), or an age ("the newest backup is at most 4 hours old"). The line's title says the number and the limit; the sentence under it says what is read and ends "Passes at <limit>".
  - No holds. A line never waits for a count of days or runs in a row: the engine keeps reading a met line until its outcome closes, so a fault shows at the next check. Where a quiet stretch is itself the claim, write it as a number that climbs and falls to 0 at a fault ("at least 3 days since the last fault"), never as "0 faults, held for 3 days".
  - Name the rows. When the number counts named things (jobs, tables, areas, checks), the source prints JSON `{ "value": <number>, "items": [{ "name": "<thing>", "ok": true | false }] }`, the proof reads the number with `"select": "field:value"` and gives `"items": { "path": "items", "name": "name", "ok": "ok" }`. The panel then shows which ones failed under the chart.
  - Say what it needs. Until the cases have run, the command exits with an error whose text is one sentence of the form `only <n> of <m> <things> have <run> yet`, for example `only 0 of 3 failure drills have run yet`. The engine reads that wording as waiting, not as a fault, files no fix for it while the number rises, and the panel shows the sentence as a note. Any other error is a fault.
  - One live source for one system. When several lines read numbers from the same running system, one ticket makes that system publish a small status file every few minutes (`{ "writtenAt": <time>, "lines": { "<name>": { "value", "items" } } }`), each line's command reads its own name from it on a 5-minute clock, and the command errors when the file is older than 3 of its periods. Name the number in the sentence under the line, so the ticket that builds it knows what to publish.
  - A ticket that builds a proof's number is done when the number is in the published source, not when its code merges. Write that as its last Done-when line; otherwise the line reads unread after its ticket closed.
  - Time stays only where time is the claim, such as "under 5 seconds" or "on time".
  - A new proof reads not met, or waiting, on the day it is filed. A proof that counts faults or misses would pass when nothing has happened, so it says what it needs (above) until its cases have run, or it counts good cases instead.
  - The whole claim: a proof never reads met while any part of its line is still false. Before you file it, try it with each part false in turn; it must read not met each time.
  - A rare event: when the case is an emergency or needs a stranger, count a harmless planted case that runs on a clock, together with the real ones. Leave out a real case the system could not have acted on. When no case can be planted, count the state that makes the fault possible.
  - Unread is never 0: a command exits with an error when it cannot read its source, when a search hits its result limit (1,000 on GitHub), or when most of the things it adds up are not measured yet.
  - The source keeps each case: before you ask for a number of cases, check that the source keeps every case and not only the latest one.
  - Count cases, not time. Give a window only when no case can be counted, and never beside a command that already looks back over hours.
  - A proof measures from the day it is filed. It never waits for a merge, a ticket or a release.
  - A span the count already implies is not a second condition. N checks that run every H hours take N times H hours, so do not also ask for that many days. Work out the arithmetic before you write both.
  - A total that grows counts from a named start ("N items since the fix"). A window such as "this week" resets and hides the progress.
  - Replay before you wait. When past cases exist, replay them instead of waiting for new ones, for example the last four weekly picks run through the new code and compared with the old answers. Say how many past cases exist and which are skipped, with the reason for each. If fewer than the target can be replayed, the proof stops and says so; it never pads the count.
  - Never ask for a part whose own proof needs a second proof layer, such as a release that must itself be tested before the part that uses it. Merge the two, or drop the part.

  | Poor | Good |
  |---|---|
  | "yes", the tool has its new name everywhere | No files still use the old name |
  | 0 faults, held for 3 days | 0 of 50 planted pushes leak something private, planted again every 4 hours |
  | 0, where the command prints failed parts plus stale machines | 4 machines refuse every planted leak |
  | 0 missed weeks, where no round has run yet | 4 of the newest 4 weekly rounds finished on time |
| 0 unanswered emergencies, where none has happened | The slowest of the newest 4 planted harmless emergencies was answered within 10 minutes |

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

## Check the plan for these faults

These faults come from filing one real plan with 13 tickets. The filing check does not find them, so look for them before a reviewer does. They add to the proof rules above. Where a row and a proof rule differ, the proof rule wins.

| Area | Rule | The fault it stops |
|---|---|---|
| Proofs | The first ticket of the chain stores what a proof counts. | A ticket could not close until a later ticket, which waited on it, stored the record. |
| Proofs | A count of runs on "the code people use" names the list of files that make that code. A change to one of them sets the count to 0, so keep the list and the count small. | Each ticket picks its own list, and an old pass stands for new code. |
| Proofs | Say what adds nothing and resets nothing: a test session, a closed object, a person who left early. | Test traffic fills the count, or normal use sets it to 0. |
| Proofs | When two kinds must both work, name both in `measure`, and count one kind only as far as the other. | 40 good cases of one kind hide a broken second kind. |
| Proofs | Code checks numbers, times, names and states. A second session checks every other statement against the record. | A reply with right numbers and a false cause passes. |
| Proofs | A command that a ticket still has to build may be a source. Its line reads not met until the command works, and an unread check files no fix while a build ticket of the line is open. | A line gets a weak reason because its command is not there yet. |
| Proofs | Keep each present command that another outcome's proof reads. | A rename breaks the proof of another outcome. |
| Rigor | Each miss has a way to its fix. A build files no ticket, so a job files the miss through the ticket door, or the result lists it as an open part with its repository. | The proof finds a fault that nobody repairs. |
| Rigor | A limit on paid replies or runs says what happens at the limit and after a later change. | The job stops for good and its line can never be met. |
| Rigor | A last review and the runs before it pass on the same version. | A fix from the review makes the runs old, or a fix from a run makes the review old. |
| Rigor | A reason that names a review has a ticket that runs it, with a reviewer who did not build the work. | The builder's own pictures close the line. |
| Tests | Code builds the list of cases from the contract where it can. A missing test, a skipped test and a pass on the second try each count as not passed. | A new action ships with no test and the check stays green. |
| Tests | A result names the commit of each repository it tested. | A change in the engine breaks the app and the old result still reads 0. |
| Tests | A case that stops or breaks the engine runs against a second engine with its own empty board. | A test run stops the live engine. |
| Order | An After row names each line that this line waits for, and no other. It only orders the card: `blockers` hold the tickets. | The card shows a wait that is not real, or hides one that is. |
| Speed | Fetch the latest main of each repository before you read a rule, run a check or cut a branch. | The plan follows a rule that has changed. |
| Speed | Give the reviewer the tickets with the outcome. Ask for at most 12 faults, then 6, then 3, each with its exact new text. | Deadlocks between tickets show only when the tickets are there. |
| Files | Put each file a ticket uses on a branch of a private repository (a page as a zip: an agent gets only the first 20,000 characters of a text file in its prompt), and name the branch and the folder in the ticket. Never attach a file in the tracker, and never put it on a public repository: the filing door and the filing hook refuse a new ticket that links a tracker attachment. A file that still gets into the tracker, or that the owner adds in the app, the engine takes along itself. | The builder never sees the design, or the job runs only on the engine machine. |
| After | Read each filed ticket again and compare its text, line, blockers and files with the plan. | The receipt shows that a ticket exists, not that it says the right thing. |

## 2. Run the command

```bash
outcome-factory file plan.json
```

Where `outcome-factory` is not on the command path, run the command the refusal names: the engine's own Node and CLI by their
full paths, with `file <plan file>`.

A plan that fails the check writes nothing: the command prints each fault and exits 1. Fix the plan and run it again. The
same plan sent again files nothing twice, so a run that a tracker error stopped part way is finished by running it again.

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

## A build on a cell with no command

A build that runs on a remote or Railway cell has no `outcome-factory` command. When its ticket asks for filing, the build gives
the plan in its RESULT line as `"filing"`, in the same shape as the plan file above, and ends done. Before the build ends, the
engine checks the plan with the same rules and files it on the engine machine, then puts the receipt (each ticket, its line, what
was refused and why) in the build's result. It takes a plan only from a ticket whose own job is to file: its Done when says it
files tickets, or it is an audit that files its own findings. Any other build's plan goes back once with the reason that the reviews
file, and is dropped when it comes again. A plan with a fault files nothing and goes back to the same build with the reason,
once for each reason, as a review's plan does. A plan with no `outcome.parent` and no `into`, from a build that sits under an
outcome, is filed under that outcome. The plan is filed once for each run: the same run giving its plan twice files nothing
twice and gets the same receipt. A build that has the command runs it, as above.

## Opening a work stream

A work stream for a new repository opens with one command, and nothing is copied by hand:

```bash
outcome-factory open-stream <name>
```

The command reads the GitHub owner, the clone folder, the tracker team and the remote-cell list from the config, so it asks for the name alone. In this order, each step reading what is there first:

1. **Repository.** It makes `<owner>/<name>` private when it does not exist ([open-stream](reference/open-stream.md) takes `--public`).
2. **Clone.** It clones the repository next to the others in `adapters.repos`.
3. **Seed.** It adds each file of `seed/` the repository lacks (a rules file, an ignore list and a `gate` check) and pushes them to the default branch. A file already there is never replaced.
4. **Protection.** It makes the default branch require the `gate` check. A branch with its own rules keeps them and gains `gate`.
5. **Labels.** It makes `repo:<name>` and `stream:<id>` in the tracker's first team.
6. **Config.** It adds the repository to `adapters.repos`, a lane for the stream and, while the remote command reads a list, the repository to `adapters.agent.remoteSlots.repos`. It keeps the old file beside the new one as `<config>.before-<name>`. The running engine takes the change at its next config read.

It prints one row for each step, then one `todo` line for each thing a person or another repository must still do. The job service's repository list is one while the remote command reads a list (any command but this package's `cell/client.mjs`): it is in the job service's own repository, and until the name is there, every remote job of the stream is refused. A second run prints `already` for every step and changes nothing.

Then file the stream's first outcome with a plan as above; its tickets name the repository in `repo`.

## Direct tracker writes are refused

A session's direct tracker write of a new outcome, or of a new ticket under an outcome, is refused, and the refusal names
`outcome-factory file <plan file>` as a command that runs on this Mac (the engine's Node and CLI by full path). An edit of
an existing ticket is not refused, but a link it writes between tickets of two outcomes is, and the refusal names the outcome link to use. The refusal is a Claude Code hook
(`src/filing-hook.mjs`). The engine installs it in each repository of `adapters.repos`, in that clone's
`.claude/settings.local.json`, when it starts and when the repository list changes. A repository it cannot install in is named
in one line of the engine log and in an alarm.

## Only the tracker's tickets

With a tracker other than the local board connected, every ticket on the engine's board is a ticket of that tracker.
The engine's one writer of tickets refuses a new ticket from any other source, so no door makes one: `POST /api/events`
refuses a new `ticket.upsert` and names `POST /api/filing`, and `POST /api/goals` and `outcome-factory goal` file the
outcome in the tracker first (the command needs a serving engine for that). At start, and after each tracker read, the
engine looks for an open ticket on its board that the tracker does not hold. It files each one in the tracker once,
under the same parent and Done-when line, its text naming its branch, pull request and open question, and then closes
the board copy with a note that names the new ticket. Closed ones stay as history. Until then the ticket starts no run;
one the tracker refuses raises one alarm that names it and the reason, and is tried again after 15 minutes.

## Which job a ticket takes

A ticket takes the default job unless a `job:` label names another. A ticket whose text asks a person to pick or approve a look takes the design job. So does any other ticket of the default job whose text names a page, when the engine reads that it changes what a person sees: it reads the title and body once, before the first step. Write a `job:` label to keep such a ticket on the job it names ([the design runbook](reference/runbook.md#the-design-runbook)).

A ticket with a line `Restores: <the approved look or rule>` is a small fix. It stays on the default job and merges with no question about its look, unless it says `Owner review: yes`. A new look is a design ticket.

## Findings of a design audit

- One ticket for each root cause. File the fewest tickets, with no duplicates.
- A shared part that is wrong on many screens is one ticket that lists every screen.
- Several faults on one screen are one ticket for that screen.
- Small leftovers are one ticket for each audit.
- Every ticket has a picture and the lines `Screen:`, `State:`, `Width:` and `Right:` (what right looks like).

## A ticket's priority

A plan ticket may carry `"priority"`: `urgent`, `high`, `medium` or `low`. The door sets it in the write that makes the ticket, so an
urgent fix is ordered as urgent from its first moment on the board, with no second write. Leave it out for no priority. Any other
value is refused with the four allowed ones, and nothing is filed. A tracker with no priority of its own files the ticket, and the
receipt says the priority was not set. Sending the same plan again never resets a priority changed since.

## A repair of a red main you file by hand

The engine files the repair of a red main by itself, but it files nothing for a main that was already red before it looked. It also
reads the newest run of the required check on main by itself, while the repository has a live run. With no open repair ticket
it then files one. When you file the repair yourself, give its plan ticket `"role": "main-repair"`: the red main record then names your
ticket and files no second one. A red main holds no merge in the engine.

The first paragraph of a repair ticket is the answer of the workflow `culprit.yml`, when the repository has one: "Broken by: pull request
<n>, commit <sha>, ticket <id>. Fix or revert that merge first.", or "The failure did not repeat: <run link>.", or "The failure is repaired: a newer commit of main passed the gate. <run link>.", or "The culprit run gave
no answer: <run link>." The repair is filed at once and never waits for it. The engine reads the answer (the annotation `broken-by` of the
job `culprit` in the run `culprit of <sha>`) when it files, when the run ends, and at a look at main, and writes the paragraph in the
tracker and on the board once; the same answer read twice writes nothing, and the answer for a newer failed commit replaces the
paragraph. The changed text reaches a build that is already running as any changed text does. A repository with no `culprit.yml` keeps
the text as it was, and a read that fails adds nothing.

## Fix tickets the engine files

The engine files some fix tickets by itself: an engine fault that stopped a step, a red proof whose proof check found work missing
or broke (or the same unread reason twice; at most one open under a line). A proof that an agent reads and cannot be read waits twice as long before each next read, up to a day, and is read at once when the cause clears. A proof that code reads is read again on its own clock, however often it was unread. The cause is the reason code of the unread check-in, never its words, so two reasons that differ only in a number are one cause. A read where the data has not landed yet is pending: it files no fix, resets no count of good cases in a row and is no failure. Unread is never a pass. Once every ticket under the line is closed, after 6 unread or pending reads in a row for one cause, or one day of them for a proof read once a day, exactly one open fix ticket names the cause and the machine, also when the cause is the machine and not the repository (a checkout that is behind, a script in no branch), and the owner's Fix it on a watch finding. Each kind is one entry of the fix index in `src/fixes.mjs`: what files
it, its title and text, the ticket it goes under, the line it serves and the causes it fixes. One writer builds every one of them
and files it through the ticket door (`fileChild`). One miss files one fix: before a proof miss or an outcome review files a fix, the engine
compares it with every open build ticket of the whole outcome, not only of its own Done-when line. When one already covers the root cause (the
session names it in `covered`, or the new title is a near-copy of its title), nothing new is filed and that ticket takes the line too. While a fix ticket for the same cause is open, a new finding joins it and files
no copy. To add a fix kind, add an entry to the index.

A fix for a proof that code cannot read names what the proof reads (the full address or command, the machine, what it selects) and the newest error, with any key or token left out. It says the source itself can be wrong or moved, and that the result then gives the corrected source. After a fix that did not help, the engine reads the same source once more on its own clock. When it still fails for the same cause, the engine files no copy: the proof check looks at the line once with the earlier fixes and picks one. The proof is wrong, so it saves the corrected proof by the present rules (a looser proof still goes to the owner), or work is missing, so one ticket names each earlier fix and what it missed. After two finished fixes for one line and cause, no third plain fix is filed: one redesign ticket stays open instead, as for alarms. The fixes are counted from the board, so a line with earlier fixes stops too. A new cause, and a source that gave a value since the last fix, start fresh.

When a ticket under a Done-when line closes, the engine reads that line's proof once more: the wake. The read says whether the proof now passes, whether the data landed, and whether the proof needs a change. The wake comes on top of the proof's own clock and never replaces it. A fix filed for a red proof after a merge names the last merged ticket under the line: "The last change under this line was <ticket> (pull request <repository> #<number>), merged <time>. This failure may come from it." The engine writes only the facts it stored for that merge.

A line with an open build ticket under it wakes no proof-check agent for a bad reading alone: the work is on its way. The line goes to the
why step once for each build ticket that lands and still leaves a miss, and once when a proof that had held breaks. The step gets each open
ticket under the line (its id, title, stage and text, cut to a shared size) and the ids of the fixes already done. A `work` pick on such a line
gives `read` (every open ticket under the line) and `gap` (what none of them covers); the engine sends the answer back when an id is missing
or `gap` is empty. With a stated gap, one ticket for that gap is filed also while the proof's earlier fix is open, and the same gap on the
next wake files nothing. The outcome review follows the same rule: it reads the fixes already filed first, then files only the difference.

An engine fault is filed under the outcome of the ticket that broke (its nearest open outcome, or the ticket itself when it is the
outcome), on that ticket's own line, in the repository of `filing.alarms.repo`. The ticket waits on it with a plain ticket link, so no
outcome waits on another. Each outcome files its own fix, so two outcomes with the same fault file two tickets; inside one outcome an
open fix is reused. The outcome `filing.alarms.under` holds a fix only for a ticket under no open outcome; with none configured, the engine files no such fix and asks.

An alarm that keeps coming back is one more kind (`alarm` in the fix index), one ticket for each cause, whatever the tickets and
repositories it was raised on. The cause is the alarm family plus what failed, with no ticket, pull request, run, count or time in
it, and the ticket is called `Fix the recurring alarm <cause>`. It is filed under the nearest open outcome of the alarm's ticket, else
under `filing.alarms.under`, on that ticket's line, else the outcome's first unmet line, in the repository of `filing.alarms.repo`.
One pass in each tick files it when a cause of class `fix` holds 3 raises in its open episodes together, recovered 3 times in 24 hours
together, or has a row that stood for 1 hour. A `wait` alarm acts only on the 3 recoveries; an `owner` alarm never files a ticket. When an
open ticket of the outcome already covers the cause, the alarm names it and nothing is filed. An alarm raised on that fix ticket joins
its cause and files nothing. Nothing more is filed until the cause changes or the ticket ends: a canceled ticket keeps its cause quiet; after a
done ticket, counting starts again at the next engine start, and a cause raised again gets one new ticket that names the finished one.
The ticket that raised the alarm does not wait on the fix. With no tracker or no open outcome the alarm becomes an `owner` alarm that
says so; a refused filing is held and tried again after a growing wait. `outcome-factory alarms check unacted` counts what the pass left
(docs/reference/alarms.md).

That outcome holds small fixes and never takes an outcome link. When a wait the engine writes would cross two outcomes and one end
sits under it, the ticket under it moves to the other end's outcome: its parent, its Done-when line and the line key in its title
change, the open tickets beside it that it is linked to move with it, a note on each says so, and the wait is a ticket link there. The blockers route and the filing door's `blocks` and
`waits` fates refuse an outcome link with that outcome at either end.

A build that ends done also accounts for each Done-when item of its ticket by number from 1: `met` holds `{"line", "evidence"}` for each item it met, and a `leftOut` entry carries `"line"` for each item still open. A done result that leaves an item out goes back once with the missing numbers named. A ticket with no Done-when list owes none.

A build that ends done always gives a `leftOut` list; an empty list says nothing is left. Each entry is `{"part", "state", "repo"}`.
`state` is `running` (something still runs), `own` (the build's own Done when) or `new` (work the build could not finish: `repo` is required). The engine
reads these fields and nothing in the words of `result` (`gate`, `findings`, `leftOut`, with `needsOwner` on each finding): a
sentence such as "Not built:" or "is not done", "still runs" or a ticket id inside a part files nothing, waits for nothing and picks no
repository. A missing or wrong-typed field goes back to the agent with the shape named, and after two returns the step fails with the
fault code `result-field`. A run already in flight with an older shape (an entry that is a plain text) is sent back like any wrong shape.
An entry may add `"skipped":{"ticket","round"}`, the question and round of an answer in which the owner told the ticket to skip that part.
The engine checks that this answer exists on the ticket, its outcome or a ticket under it, and that the owner gave it: an answer the engine decided
for him is none. A checked mark files no ticket; the engine writes one note on the ticket and one on its outcome with the part and his words, and the
line the ticket serves reads "skipped" by the owner, never met. An entry whose mark names no such answer is an open part like any other. No word of the part is read.
A result whose `gate` is `fail` with no `findings` list, an empty one or a finding with no `needsOwner` is sent back once with the field
to give; a result with no `gate` field (a run that started before the field) ends as it is. `finished` lists finished work for people.
A build files no ticket. A `new` part is sent back once to finish it now. A part the build still lists after that is stored on its
ticket as one record, `{ missing: [{ part, state, repo }], findings }`, and the build ends; its done comment names each part. The
findings of a result whose `gate` is `fail` that are not the owner's call go into the same record. The review of the outcome reads
the record and files the fewest tickets that cover it. A ticket has no review when it has no parent, or its parent is closed or is no
outcome with a review of its own. Its `new` parts and those findings then go back to the build once, and a part left after that is kept
on the ticket. A `filing` plan from a build whose ticket does not file tickets goes back once; when it
comes again, nothing is filed and its titles are stored as missing parts. The same build is refused at `outcome-factory file` and the API. The setting `filing.leftoverParts` does nothing now; a config that has it still loads. An entry
that an open ticket already holds is `{"part", "ticket"}` and is not recorded. A `new` part whose text equals the build's title or one
of its Done-when lines exactly is the ticket itself. A ticket never waits to look again and never holds for a live check: it closes when its
work merges. A `running` or `own` part is noted on the ticket and left to the line's proof, which reads it on its own clock and once more
when the ticket closes. A run that waited to look again, or held for a live check, when the engine updated ends as done at start, and the
proof of its line is read.

The merge ends a ticket that changes code. Nothing holds it open after: no watch, no deploy, no missing result. A done ticket never
opens again. An answer that orders a change after the merge, a restart of a done ticket with a note, and work the owner starts after
it ended are new work: the engine files one new ticket that names the old one, beside it. A check of a live page or of time belongs
to the line's proof, never to a ticket.

A review's findings are filed once, by its plan: the engine files nothing from a review's summary. A review that lists an open part in
its `leftOut` field with no ticket for it is sent back once to add the ticket, with its line and its repository. An entry is held by
the ticket of its plan it numbers (`{"part", "plan"}`, from 1) or the open ticket it names (`{"part", "ticket"}`); shared words hold
nothing. A part still left out after that is noted on the outcome. A review that asks or waits is not sent back.

A review files the fewest tickets that cover the whole gap, one for each root cause. When two tickets of its plan serve one line in one
repository, the second gives `separate`: the reason it cannot be one ticket with the first. A ticket whose title or Done when equals
one already closed under the outcome gives `again`: what is different this time. A plan without them is sent back once; the reasons
stand at the top of the filed ticket. A line with a proof is never judged by the review, but the review files for it: when the tickets of
such a line are finished and one of them reported a missing part, or the proof is not met, the review runs with that line in `gaps`.
Each finish starts one such look. The why step of the proof check files nothing for a line that got a ticket after it read the line's open tickets.

An edit of a ticket's text or an owner comment on it while its build runs reaches the build before it ends. When a build step ends
done, the engine reads the ticket from the tracker again. A changed text (line keys aside) or a comment written during the step sends
the step back once with the ticket as it stands now, so a Done-when line added mid-run is built or named undone, never closed past.

Every ticket the engine files by itself (a review's fix, a proof or watch fix, a follow-up, an alarm's fix) carries the `engine`
role, kept by the engine and shown in the tracker, and names the Done-when line it serves. The filing check counts only the
tickets a session filed, so an engine ticket never fills an empty line. A review files its fix tickets only on an outcome that
passes the filing check.

Every audit round and audit ticket carries one shape, from `src/audit-shape.mjs`:

> Audit shape: find faults, rank them, and file the fixes grouped by root cause, with a typed proof on every Done-when line, or a short reason when merged code alone settles it. The owner gets no pick of findings. Ask the owner only about money, client data or secrets, a new name or look, a release, or a step only he can do. A rerun adds to its own earlier fix outcome and never files a second one for the same causes. A rerun names the line each fix serves by its key, and a fix on another line is refused. Before you file, read the open tickets of this repository and those finished since this audit started. Read the substance of each ticket, not only its title. Do not file a finding that a ticket already covers: name that ticket in your result. Group what is left by root cause: one ticket for each root cause, and one ticket for the small leftovers. File once, at the end, into the open fix outcome of this audit when it has one.

`outcome-factory proof shape` lists the open round and audit tickets under a parent "<name> is audited on a schedule" whose text holds an old word (owner picks, his pick, one pick each, findings come to him) or lacks "root cause" or "typed proof", and ends with the count alone. `--fix` rewrites their text to the shape. Both leave out a ticket set to `Owner review: yes`.

The line `Owner review: yes` or `Owner review: no` on a schedule is the one setting of who picks. The review copies it into each round and each audit ticket. With `yes`, the audit files nothing: it gives the owner the ranked findings, each with its gain, and he picks. `yes` outranks any other sentence of the same ticket. With `no`, or no line, the audit files its fixes itself.

An audit whose text rules that the owner gets no pick ("The owner gets no pick for this audit", or a line `Owner review: no`) does
not carry the `owner-review` role, whatever its role record says. A round filed under it, by a schedule or by the engine, does not
take the role either, unless its own text asks the owner. Its pull request merges with no question when it names no picture, and
the ticket gets a note that says why. A change that names a picture of a new look still asks him, with the pictures.

## A ticket's browser object

A plan ticket may carry `browser`: `{ "apps": ["repo"], "changes": [{ "app": "repo", "method": "POST", "path": "/api/x", "times": 3 }] }`. The filing door writes it into the ticket's text as one fenced `browser` block, which the engine reads to place the ticket on the machine that has the signed-in browser. A name that `adapters.agent.browser.apps` lacks (`repo` is always known), or a change with no method or path, is refused, and the fault lists the known names. See [reference/browser.md](reference/browser.md).
