# faults

```bash
outcome-factory faults --hours <n> --untyped|--unknown [--config <file>]
outcome-factory faults --audit-reads|--root-tickets|--stayed-gone [--config <file>]
```

`faults --untyped` prints one number: how many records of broken steps, fix tickets and events lack their type or their evidence. The goal is 0. It reads the database and changes nothing. `--hours` is the window; with no number it is 24.

The number adds four parts.

| Part | Adds |
| --- | --- |
| Records | 1 for each engine fault record of the window with no listed code, no step or last run, neither a place nor a reason for none, a place on a code that has none or on an error that was not thrown, a place in `src/faults.mjs`, `src/diagnose.mjs` or `src/posthog-watch.mjs`, or (a failed check) no check name or no log lines. |
| Fix tickets | 1 for each fix ticket filed or joined in the window whose text lacks "Cause code:", "Step:", "Last run:" or "Place:" (and "Check:" and "Log:" for a failed check), or that has no record. |
| Events | 1 for each `engine:step.failed` and `engine:fault.seen` event of the window with no record. |
| No record | 1 when the window holds no record at all. |

Records from before the first one written are not counted. The idle engine has no step, so its record is not counted for that.

## What a fix ticket holds

A fix ticket for an engine fault lists its evidence as labeled lines: "Cause code:", "Step:", "Last run:", "Engine version:", "Place:" and, for a failed check, "Check:" and "Log:". A field the record lacks reads "none". Secret values, email addresses and home folder paths are masked before the text leaves the machine, in a new ticket and in a comment.

An open fix of the same fault is joined, not copied. Two records are one fault when the step matches and the place (file and function) or the cause code matches. The cause codes `unknown` and `checks-failed` never match by code alone, and a failed check matches by its check and test names. A joined fix gets the new evidence as one comment, at most once a day. The record keeps the id of the fix.

## faults --unknown

`faults --unknown` prints one number: the faults with no cause code of their own. The goal is 0. It reads the database and changes nothing.

| Part | Adds |
| --- | --- |
| Unknown past its retries | 1 for each run and step with engine records of the code `unknown` that broke a fourth time, or after `limits.unknownTries` retries, whichever comes first. A fault that passed on a retry adds nothing. A ticket filed or not does not matter. |
| Code not listed | 1 for each engine record whose code is not in `src/fault-codes.json`. |
| Missing code | 1 for each of `agent-killed`, `behind-base`, `branch-parted` and `note-refused` that the list lacks. |

The engine also names these kinds on the thrown error: `base-moved`, `head-moved`, `diff-unreadable`, `audit-no-findings`, `no-filing-door`, `remote-main-unread`, `worktree-branch`, `not-a-work-tree`, `unknown-repo`, `pr-closed`, `landing-unfinished`, `step-cut-off` (a step cut off again and again by the engine's own count), `old-history` (a branch that starts at a commit the remote main lacks: nothing is pushed and the run starts again from main; no fix ticket is filed), `intake-shape` (a step stored a value of the wrong shape under a declared intake name) and `job-raw-database` (a step reached for the raw database through its job's handle) and `restart-unchanged` (a start the restart rule refused, because nothing changed since the last run ended: the record is written before the fix ticket is filed). A run holds for no live check: a ticket closes when its work merges, and the proof of its Done-when line reads the live system. A saved commit that is on neither the branch nor main is no step fault: the run goes on and its record has the code `saved-commit-missing`.
| No record | 1 when the window holds no record. |

Owner classes and archived repositories are no engine fault and stay outside. An error nobody has seen has no code yet: it stays `unknown` and is counted, never hidden under a catch-all code.

## faults --closed-early

```bash
outcome-factory faults --closed-early [--config <file>]
```

Prints one line for each wrongly closed fix, its id and a typed reason, then a final line with the count. The goal is 0. It reads the database and changes nothing.

| Reason | Adds a line for |
| --- | --- |
| `step-never-ran` | A fix done since the first confirmed one whose broken step never ran after the merge. |
| `under-quiet-hours` | A fix done less than `limits.faultQuietHours` after that step ran. |
| `fault-returned` | A fix done, or confirmed, whose same fault came again on a version that holds it and that is not open again. |
| `not-confirmed` | A fix done since the first confirmed one that fails another confirmation rule, with no reason reverted, duplicate or cancelled-by-owner. |
| `ended-unconfirmed-with-pass` | A fix that ended unconfirmed and has a pass entry. |
| `dependent-still-waiting` | A fix merged and held by the running engine while a ticket still waits on it; the line names that ticket. |

A fix is never closed as confirmed while one of the first three holds: the close is refused and the fix stays open. With no fix confirmed yet, nothing is counted.

## A fix stays open after its merge

A fault fix stays open after its merge and watches; no agent runs and it holds no slot. Its card says "Watching that the fault stays gone". Its pull request says that the ticket stays open until the fault is shown gone. The broken ticket runs again once the running engine holds the fix (the release that holds the merge commit, or a later one). The fix is confirmed when the broken step passed on such a version, `limits.faultQuietHours` (24) passed after that pass, the same fault did not come again on such a version, and the test named in the result field `faultTest` is among the merged files. It then closes with one comment. With no pass in `limits.faultUnconfirmedDays` (7), it ends unconfirmed: cancelled, never done. A close reason is one of reverted, duplicate, cancelled-by-owner, unconfirmed.

## faults --reports

`faults --reports` prints one number: the bad fault reports the last look of the PostHog watcher found. The goal is 0. A proof reads that number, so it prints nothing else. `faults --reports --list` prints the number, then one line for each bad group: its fingerprint and what is missing (a cause class, a place, or a stated reason for none), a sender with no classed report, or an old look. It reads the database and changes nothing. A message never leaves the engine, and this count is the check that one did not.

| Part | Adds |
| --- | --- |
| Bad report | 1 for each report of the last 24 hours, of a version at or after the first that sent a cause or an origin, per sender. It is bad when it holds a property its event does not list (PostHog's own `$` keys in `src/posthog-watch.json` pass) or a value its type refuses; when a crash, uncaught or connect, or a loop or stuck run with an origin other than none, has no cause and no error class, or the class `other`; when a loop with origin none has no cause; when it has no origin, origin `unplaced`, origin `ours` with no file, or origin `none` on a crash or uncaught error; or when its place only detects. Idle and slow need no class. |
| Two places | 1 for each finding whose reports hold two different class and place pairs. |
| No classed sender | 1 for each sender (engine, Mac app) whose first classed report has not arrived. |
| Old look | 1 when the last look that read PostHog is older than 8 hours. A failed look keeps the old number and its time. |

## A fault that comes back after a fix

The same fault on a version that holds a watching fix (a version of the release that holds the merge, or a later one) files a revert first: a build that reverts the fix's pull request and merges without the owner's yes. Its key holds the pull request number, so a second revert of one fix files its own ticket. Then the same fix ticket goes back to its build behind that revert, with the new record as its instruction, and its broken ticket waits on it again. No second fix ticket is filed. A fix with no pull request, or one that cannot be found, goes back with no revert and says so. After two send-backs the next return asks the owner, with the cause code named. A fix that was confirmed or unconfirmed opens again with no revert. A record on a version without the fix, and a fix the owner closed or cancelled, change nothing.

## A watcher's fix

A fix the PostHog watcher filed watches after its merge the same way: it stays open, its finding counts as fixed with its version, and the wait, the blocker rule, the `faultTest` rule and the close reasons are the engine fault fix's. The step ran when the usage rows show a non-test install on a version that holds the fix (`app_opened` for an app fix, `engine_started` for an engine fix; an engine row is read in the numbering of the engine's releases, `engine_version`). The quiet window `limits.fixStopHours` starts at the first such row, not at the release. The fix is confirmed when that row, the window with no sighting on a holding version and the named test among the merged files all hold. With no such row in `limits.faultUnconfirmedDays` it ends unconfirmed. A placed finding that returns on a holding version is reverted and its ticket goes back to build behind the revert; a finding with no cause place, or one fix for several findings, goes back with no revert. After two send-backs the finding is asked again. A closed fix whose finding returns opens again. The owner skipping the finding or stopping the watch closes the fix with cancelled-by-owner. `faults --closed-early` counts watched fixes too.

## The PostHog record of an audit

An audit that reads PostHog gives a `posthog` object in its done RESULT line. The engine keeps it whole as one entry on the audit ticket, keyed by ticket and run. An object with a missing or wrong-typed field goes back to the audit once with the fault, as a bad `parts` list does. The object holds counts, versions, fingerprints and ticket ids only.

The first prompt of an audit of a repository that is on the list below, or that has a record, adds `PostHog from:` (the `to` of its newest complete record; before the first one, 2026-12-23T16:46:00Z for the two listed repositories) and one row for each done fault ticket of its records: id, fingerprints, merge commit. The audit reads fixes from those rows only. A record whose `from` is later than the `PostHog from` given is stored with `complete: false` and the gap "the read started late". An audit of a repository with an earlier record that gives no `posthog` object keeps a record with `complete: false` and the gap "the audit gave no read".

The three counts each print one number and read the store only. They exit with an error when it cannot be read. The listed repositories are `oficiallyAkshay/outcome-factory` and `oficiallyAkshay/outcome-factory-mac` (one list, `COUNTED_REPOS` in `src/posthog-record.mjs`); records of any other repository are stored and not counted. A listed repository with no record counts 0.

| Command | Prints |
| --- | --- |
| `faults --audit-reads` | The lowest, over the listed repositories, of the newest records in a row with `complete: true` and `from` not later than the `to` of the record before. With no record at all it exits with an error, never 0. |
| `faults --root-tickets` | The lowest, over the listed repositories, of the tickets its records list with the verdict `held` that the board holds and that are not cancelled. A ticket is found by the filing receipt of the audit's plan (plan key and ticket key). |
| `faults --stayed-gone` | The newest good cases in a row. One case for each fault ticket, from the first record with `complete: true` whose `fixes` entry for it has `ran` of 1 or more. `returned` 0 is good, more is a miss. A fix with `ran` 0 in every record is no case. |
