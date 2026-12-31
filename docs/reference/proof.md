# proof

```bash
outcome-factory proof audit [--judged-numbers [--list] | --no-evidence [--list] | --standard [--count]]
outcome-factory proof scenarios
outcome-factory proof convert [--apply]
outcome-factory proof shape [--fix]
outcome-factory proof agent-reads --hours <n> (--typed | --unchanged | --unread-repeats)
outcome-factory proof presses (--ended | --started)
```

Checks every proof of every open outcome, in every work stream, and prints one line for each fault. It reads the engine's store and each proof's source. It changes nothing and starts nothing, so a proof in a paused work stream is checked from its definition and its reach, the same as any other.

With `--judged-numbers --list` it prints one tab-split row for each counted line instead (outcome, line, part, source type), so the lines can be worked through. With `--judged-numbers` alone it prints one number and nothing else: the old proofs that still need an agent, on the lines of open outcomes that are open, waiting or met. Each line counts once, by the proof's shape and never by the words of the line. The number adds three parts:

- **Still read:** code cannot read the proof yet. It is `judged-text` with a number target, or a typed source with no `select` that code can run (see the selector list in [filing](../filing.md)). An exception leaves it out: the line's reason counts only when it names the source type or the selector that code lacks.
- **Converted:** code reads the proof (a typed source with a selector), an agent has read it (a check-in with a `saw`), and no code reading of the current source equals the last agent reading. A proof no agent read is not counted. A line whose reason names the source type or the selector (see `proof convert`) is an exception and does not count. A code reading is the newest check-in with no `saw` that was made for the proof's current source (compared by source type and fields, never by the words of a stored method).
- **Reworded:** a number target reworded as a judged yes: the proof is `judged-text` with the target "yes", an edit of it changed the target from a number to "yes", and the outcome records no reason for the line. The audit and `proof convert` share this one definition.
- **Judged, no evidence:** a `judged-text` proof that stays and has no `measure`, the words that name its evidence.

With `--standard` it prints one row for each unmet proof that breaks a writing rule code can check, and names the rule: `no-measure`; `always-true-target`; `window-beside-lookback` (a window beside a command that looks back over hours); `window-over-6-hours`; `event-on-code-source` (an event trigger on a source code reads); `source-code-cannot-read`; `adds-counts` (a command that adds different counts into one number). With `--count` it prints one number. It reads the store and changes nothing.

With `--no-evidence` it prints one number: the `judged-text` proofs with the target "yes" and no `evidence` list, on open, waiting or met lines of open outcomes. Such a proof is read at most once a day. A line whose reason names its evidence is an exception (listed on the repair ticket). With `--list` it prints one row for each line (outcome, line, and `hold` when a build ticket holds it). A proof read at most once a day says so on its line, with the next read.

The check changes nothing and starts nothing.

It finds these faults:

- A field of the proof is missing or does not pass the proof check (the same check the proof writer uses).
- The machine the proof is read on is not `engine Mac` (the Mac the engine runs on, always a machine) and not in `filing.machines`.
- The source cannot be reached from this machine: a web page that does not answer or answers 400 or more, a file that is not there, a command that is not on the command path (it is never run), or a repository that `gh api repos/<owner/name>` cannot read.
- An event the engine does not hear, or a chained proof (`proof-met`) that names no line of the outcome, its own line, or a line with no proof.
- The count of open build tickets on the line's record does not agree with the open build tickets under the line.

It also lists each open line of an open outcome that has neither a typed proof nor a reason (see [filing](../filing.md)), one row each that starts with `open`, then the outcome, the line, its title, the fault and its fix, split by tabs. These rows come after the faults and are not counted as faults, so outcomes filed before the rule show here and the count does not jump. The engine adds no proof to an old outcome.

Each fault line has four parts, split by tabs: the outcome, the line, the fault and its fix. The last line is the count of faults alone, so a proof can read it: `0` when every proof is clean. The exit code is 0 when the check ran, whatever the count.

A proof is counted beside its build tickets. An open ticket under a line never stops, hides or restarts the count: the proof is read on its clock, its check-ins count, and its clock keeps running. Only a `judged-text` proof on a clock faster than a day is not read while a build ticket under its line is open, because each of its reads pays for an agent. A proof that is met while a ticket is open waits at the close gate, in state `waiting` with the reason naming what is missing: its line closes when no build ticket under it is open and one good check-in began after the last build ticket under the line was done. A fix ticket the proof check itself filed (known by its filing record) never holds the line, and goes on once the line closes. The line's mark keeps when its last ticket was done (it moves only when the count of done tickets grows, and an edit of the proof keeps it; a cancelled ticket is no merge), and the scheduler reads a proof at once when that time is newer than its last check, even on a daily clock: that extra reading counts but files nothing. A bad check-in sets the count to 0, also while the proof waits at the gate. A proof checked "again at once" after a fix waits until no build ticket under the line is open. An unread source files no fix while a build ticket is open, and the stuck-proof alarm skips a line with one.

A met line keeps being read until its outcome closes, is stopped or is cancelled, when it has a clock and a source that code reads. Each reading is stored as a check-in and shows on the line's chart (`typedProof.checkIns`). The line stays met: a later reading that misses the target does not reopen it, files no ticket, asks no why step and does not hold the outcome open. A line with an event trigger, a watch-only line and a `judged-text` line are not read again, so no agent run is spent. A paused work stream skips these readings as it skips any other.

When a ticket under a line closes, the engine reads the line's proof once more: the wake. This one read says whether the proof now passes, whether the data landed, and whether the proof needs a change. It comes on top of the proof's own clock and never replaces it. A ticket never waits to look again and never holds for a live check: it closes when its work merges, and this read sees what the change did. A read where the data has not landed yet is pending. A pending read files no fix, resets no count of good cases in a row, and is no failure; the proof's own clock reads it again later. Unread or pending is never a pass. Once every ticket under the line is closed, 6 unread or pending reads in a row, or one day of them for a proof read once a day, file the unread fix. A fix filed for a red proof after a merge names the last merged ticket under the line and its pull request, from the merge the engine stored.

The proof check run (`proof-check`, `index/proof-check.md`) is the only reader of a proof. Its first step runs a command proof with a number target that is read on `engine Mac` itself: when the command prints one number (`42` or `42%`), that number is the check-in and no model reads it. So a live limit (free disk, memory, CPU) can be read every few minutes at no model cost. Its why step (`index/proof-why.md`) is the only one that files for a red proof: see the outcome section of the template README.

## proof presses

Each press on Check now or Check and count is one stored record (see [the API page](../api.md), Check a proof now): the route saves it and answers at once, and the read runs in the background. `proof presses` prints one number and nothing else, counted from the newest press back to the first miss:

- `--started`: the presses in a row that the front process answered in under 5 seconds. The 5 seconds come from the front process's own times, the time it got the request and the time it sent the answer.
- `--ended`: the presses among them that also ended with a reading, a value or unread with its reason. A press that has not ended is not counted here and does not reset it.

A miss is a press that ended as lost (the front process cut or refused the request) or whose answer took 5 seconds or more. A miss resets both numbers to 0. With no records both print 0. When the store cannot be read, the command prints the reason on stderr and exits 1. It reads the store and changes nothing.

## proof convert

The one pass over the old proofs of open outcomes. It reuses the code reader of the proof check run, never a new reader. For each line that `proof audit --judged-numbers` counts as converted, it reads the typed source by code once and compares the number with the last agent reading:

- They agree: the code reading is stored, so the line stops counting.
- They differ on a source that has a selector to choose: the selector is rewritten to one that gives the agent's number from the same text (a count of a list, a JSON field, or a field equal to a text), and the line is read again. A rewrite is a proof edit by the engine, so the count of that line restarts. A command has no selector to choose: its reason is recorded.
- Code cannot read the source, or no selector gives the agent's number: the line's reason is recorded on its outcome. It names the source type or the selector it lacks, so the audit lists the line as an exception.
- A line the audit counts as reworded (a number reworded as a judged yes) is no conversion. The pass restores the typed proof an edit moved the line away from, with a selector that gives the number (read once and compared with the last agent reading), and stores that reading. When no typed source is on record, or code cannot read it, or no selector gives the agent's number, it records the line's reason on its outcome, naming what code lacks, so the line is an exception. Without `--apply` the line is listed in the rows.
- A line the audit counts as still needing an agent (a `judged-text` proof with a number target, or a typed source with no selector) is settled the same way: the pass writes a typed proof with a selector that gives the last agent reading (read once and compared), or records a reason on the outcome, starting "Still with an agent:", that names the source and what code lacks. The number target is never reworded as a judged yes. The report ticket comment lists these lines with the evidence-less ones.
- A line whose proof is locked by an open build ticket (a `judged-text` proof on a clock faster than a day) is left for the next pass.
- A `judged-text` proof that stays and has no `measure` gets one, in the words of its line.
- A judged yes proof that names no evidence (`proof audit --no-evidence`) gets the evidence its words name when code can read it (a pull request written `owner/name#12`, a web address). Otherwise the line's reason on its outcome says the proof lacks evidence, so the audit lists it as an exception.

The engine runs this pass with `--apply` by itself: seven minutes after start, then every 6 hours (so at least once a day, and a restart does not reset the clock). It runs on the engine Mac, with the same code reader, and names the exceptions on the report ticket as the command does. A fault of the pass raises the alarm `proofConvert`.

Without `--apply` it writes nothing and prints what it would do: one row for each line, then a summary row with the counts and the audit number before (and after, with `--apply`).

## proof shape

Reads the open round and audit tickets under every parent whose title says "is audited on a schedule", and prints one line for each ticket that is not in the one audit shape (see [filing](../filing.md)): the ticket, a tab, and what is wrong. The words it flags are fixed in `src/audit-shape.mjs`: "owner picks", "his pick", "picks which", "one pick each", "findings come to him", "ask him which", and a text with no "root cause" or no "typed proof". The last line is the count alone, so a proof can read it: `0` when every ticket has the shape, and two reads of one board give one count. With `--fix` it first rewrites the text of each flagged ticket (it drops the sentences with old words and adds the shape once); the tracker gets the new text on the next tick. It closes nothing and files nothing. A title with old words is named and left as it is.

## proof scenarios

Runs every case of the proof system on a scratch engine and prints one line for each case: `pass` or `fail`, a tab, and the case. A failed case also names what went wrong. The last line is `yes` when every case passes, else `no`, so a proof can read it. The exit code is 0 for `yes` and 1 for `no`.

Each case starts its own engine on a scratch store in memory, with the local tracker and a stub agent. It reads no config, no tracker and no live data, and it changes nothing of the engine's own store. The cases go through the real scheduler, lock, proof check run and counting:

- A judged-text proof on a fast clock is locked while a build ticket under its line is open, and is read at once when the ticket is done.
- A clock trigger, and each event trigger: ticket done, pull request merged, CI finished, release published, run ended and report landed.
- A paused work stream writes the check-in "skipped: stream paused". A full work stream keeps the check in its queue.
- A question on another line does not stop the check. A question on the proof's own line holds that proof.
- The four red outcomes of the why step: not yet, work missing (one ticket, the proof locks, and it is checked again when the ticket is done), cannot read (a ticket only on the repeat) and proof is wrong (the source is fixed; a looser target asks the owner).
- An edit through the edit route counts again from the stored check-ins.
- A chained proof is woken by "proof met".

CI runs it in `tests/proof-scenarios.test.mjs`.

## proof agent-reads

Prints one number from the board database and changes nothing. The proof of done is zero agent reads of lines that code can read, over 24 hours. A read is a stored check-in (not a manual one, not a skip) that began in the last `--hours`, on a line whose proof code does not read (not a command source with a number target on `engine Mac`). Every rule reads the proof's shape, never a line's words. Give `--hours` and one flag:

- `--typed`: agent reads of typed-source proofs (any source but `judged-text`) in that time, plus each typed proof of an open line, not yet met and not read by code, that is due in that time and whose last check-in is not unread (an unread last check-in means its source is out of reach), plus 1 when code read no proof at all in that time.
- `--unchanged`: judged-text reads in that time that gave the same value, source and words seen as the read before on the same line, so the evidence they started with had not changed.
- `--unread-repeats`: unread check-ins in that time that came sooner than the doubled wait of their cause (the first repeat of a cause waits twice the line's clock, each next one twice the gap before it), plus each line of an open outcome whose unread cause repeated in that time and has no open fix ticket under it or more than one.

## How events arrive

An engine no webhook can reach reads GitHub every `githubPollSeconds` (30), only for repositories a waiting proof names, through the GitHub kernel ([serve](serve.md#github-calls)): conditional requests, and a spent limit waits until its reset. A quiet repository is read every 5 minutes: one with no run of the engine that has not ended, no red main and no change in that list in the last 10 minutes. The poll counts a list as handled only once it has stored the events, so a change that another reader saw first still wakes its proof. No answer for 5 minutes raises an alarm that names the cause. A release wakes only the proofs of its repository; a pull request or CI check proof is matched by its number, or workflow and branch. An event that arrives while a work stream is off is read once when the stream is live. A comment or attachment on the outcome or a ticket under it wakes its `report-landed` proof. An event proof that nothing has woken for 3 days raises an alarm.

A proof sent to a work ticket (`PUT /api/tickets/<id>/lines/<n>/proof` or its `proof/trial` twin) is refused with 409 `not_an_outcome` and one sentence naming the outcome ticket to use; nothing is stored. Send it to the outcome ticket.

Saving a command proof (`PUT /api/tickets/:id/lines/:line/proof`) answers as soon as the proof is stored, with `firstRun: { ran: true, pending: true, press }`. The command then runs once on the engine Mac as a Check now press does, and its number, or its error or a "not built yet" reason, shows on the line. A command read on another machine answers `firstRun: { ran: false, warning }`. The save is never refused for the read.

Every command except `proof scenarios` reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
