# faults

```bash
outcome-factory faults --hours <n> --untyped|--unknown [--config <file>]
outcome-factory faults --audit-reads|--root-tickets|--stayed-gone|--fixes-held [--config <file>]
```

`faults --untyped` prints one number: how many records of broken steps, fix tickets and events lack their type or their evidence. The goal is 0. It reads the database and changes nothing. `--hours` is the window; with no number it is 24.

The number adds four parts.

| Part | Adds |
| --- | --- |
| Records | 1 for each engine fault record of the window with no listed code, no step or last run, neither a place nor a reason for none, a place on a code that has none or on an error that was not thrown, a place in `src/faults.mjs` or `src/diagnose.mjs`, or (a failed check) no check name or no log lines. |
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

The engine also names these kinds on the thrown error: `base-moved`, `head-moved`, `diff-unreadable`, `audit-no-findings`, `no-filing-door`, `remote-main-unread`, `worktree-branch`, `not-a-work-tree`, `unknown-repo`, `pr-closed`, `landing-unfinished`, `live-step-handed` (a done result named a step to do, not a question, as its live check, again after its send-back), `step-cut-off` (a step cut off again and again by the engine's own count), `old-history` (a branch that starts at a commit the remote main lacks: nothing is pushed and the run starts again from main; no fix ticket is filed), `replaced-repo` (a branch that shares no history with main because the repository was replaced by one of the same name, with no pull request of the run recorded as merged: the step ends and is not tried again), `intake-shape` (a step stored a value of the wrong shape under a declared intake name) and `job-raw-database` (a step reached for the raw database through its job's handle) and `restart-unchanged` (a start the restart rule refused, because nothing changed since the last run ended: the record is written before the fix ticket is filed). A run holds for no live check: a ticket closes when its work merges, and the proof of its Done-when line reads the live system. A saved commit that is on neither the branch nor main is no step fault: the run goes on and its record has the code `saved-commit-missing`.
| No record | 1 when the window holds no record. |

Owner classes and archived repositories are no engine fault and stay outside. An error nobody has seen has no code yet: it stays `unknown` and is counted, never hidden under a catch-all code.

## faults --closed-early

```bash
outcome-factory faults --closed-early [--config <file>]
```

Prints one line for each wrongly closed fix, its id and a typed reason, then a final line with the count. The goal is 0. It reads the database and changes nothing.

| Reason | Adds a line for |
| --- | --- |
| `fault-returned` | A fix done, or confirmed, whose same fault came again on a version that holds it and that is not open again. |
| `not-confirmed` | A done fix that fails a confirmation rule (not merged, not held by the running engine, or its named test is not among the merged files), with no reason reverted, duplicate or cancelled-by-owner. |
| `dependent-still-waiting` | A fix merged and held by the running engine while a ticket still waits on it; the line names that ticket. |

A fix is never closed as confirmed while the running engine does not hold it or its fault came again: the close is refused and the fix stays open. A fix closed with no pass, or before any quiet time, is not listed.

## A fix ends once it is live

A fault fix stays open after its merge until the running engine holds the merge (the release that holds the merge commit, or a later one; a fix in another repository ends at merge and deploy); no agent runs and it holds no slot. Its card says "Waiting for the running engine to hold the fix". At the next look after that it ends done, with one comment, when the test named in the result field `faultTest` is among the merged files and the same fault did not come again. No pass and no quiet time is waited for, so the outcome that hit the fault can finish. The broken ticket runs again at the same moment. With no pull request the fix ends unconfirmed (cancelled, never done), or as a duplicate when its result names the ticket that holds the change. A close reason is one of reverted, duplicate, cancelled-by-owner, unconfirmed.

The passes of a closed fix are still recorded, with no open ticket and no run, once an hour: a pass is a completed run of the broken step, on any ticket, on a version that holds the fix; each run counts once.

## faults --fixes-held

`faults --fixes-held` prints one number and changes nothing: the fault fixes in a row, oldest first, whose broken step ran again on a version that holds the fix and whose fault did not return. A fix whose step has not run again is not counted and does not reset the count. A return of the fault sets the count to 0. The proof of the line "the fault stays gone" reads it; its target is 50.

## faults --reports

`faults --reports` prints one number: the bad fault reports the audits found. The goal is 0. A proof reads that number, so it prints nothing else; `faults --reports --list` adds one line after it for each part that adds to it. It is the sum of `bad` of the newest PostHog record of each repository (see "The PostHog record of an audit"), plus 1 when the newest record of all is older than 8 days, plus 1 for each of `oficiallyAkshay/outcome-factory` and `oficiallyAkshay/outcome-factory-mac` that has no record yet. It reads the database and changes nothing. A message never leaves the engine, and this count is the check that one did not.

| Part | Adds |
| --- | --- |
| Bad reports | The `bad` count of the newest record of each repository. |
| Old record | 1 when the newest record is older than 8 days. |
| No record | 1 for each of the two listed repositories with no record yet. |

## A fault that comes back after a fix

The same fault on a version that holds a watching fix (a version of the release that holds the merge, or a later one) files a revert first: a build that reverts the fix's pull request and merges without the owner's yes. Its key holds the pull request number, so a second revert of one fix files its own ticket. Then the same fix ticket goes back to its build behind that revert, with the new record as its instruction, and its broken ticket waits on it again. No second fix ticket is filed. A fix with no pull request, or one that cannot be found, goes back with no revert and says so. After two send-backs the next return asks the owner, with the cause code named. A fix the engine closed is reverted the same way, its ticket opens again and goes back to its build with the same limit of two send-backs. A record on a version without the fix, and a fix the owner closed or cancelled, change nothing.

## The PostHog record of an audit

An audit that reads PostHog gives a `posthog` object in its done RESULT line. The engine keeps it whole as one entry on the audit ticket, keyed by ticket and run. An object with a missing or wrong-typed field goes back to the audit once with the fault, as a bad `parts` list does. The object holds counts, versions, fingerprints and ticket ids only.

The first prompt of an audit of a repository that is on the list below, or that has a record, adds `PostHog from:` (the `to` of its newest complete record; before the first one, 2026-12-23T16:46:00Z for the two listed repositories) and one row for each done fault ticket of its records: id, fingerprints, merge commit. The audit reads fixes from those rows only. A record whose `from` is later than the `PostHog from` given is stored with `complete: false` and the gap "the read started late". An audit of a repository with an earlier record that gives no `posthog` object keeps a record with `complete: false` and the gap "the audit gave no read".

The three counts each print one number and read the store only. They exit with an error when it cannot be read. The listed repositories are `oficiallyAkshay/outcome-factory` and `oficiallyAkshay/outcome-factory-mac` (one list, `COUNTED_REPOS` in `src/posthog-record.mjs`); records of any other repository are stored and not counted. A listed repository with no record counts 0.

| Command | Prints |
| --- | --- |
| `faults --audit-reads` | The lowest, over the listed repositories, of the newest records in a row with `complete: true` and `from` not later than the `to` of the record before. With no record at all it prints 0. |
| `faults --root-tickets` | The lowest, over the listed repositories, of the tickets its records list with the verdict `held` that the board holds and that are not cancelled. A ticket is found by the filing receipt of the audit's plan (plan key and ticket key). |
| `faults --stayed-gone` | The newest good cases in a row. One case for each fault ticket, from the first record with `complete: true` whose `fixes` entry for it has `ran` of 1 or more. `returned` 0 is good, more is a miss. A fix with `ran` 0 in every record is no case. |

The engine files that audit itself: each pass, a listed repository with no record, or a newest record older than 6 days, and no open audit of it, gets one audit ticket (`src/posthog-audit.mjs`).
