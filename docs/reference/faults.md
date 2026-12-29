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

Prints one line for each wrongly ended fix, its id and a typed reason, then a final line with the count. The goal is 0. It reads the database and changes nothing.

| Reason | Adds a line for |
| --- | --- |
| `ended-before-merge` | A done fault fix with no merge on record, and no reason reverted, duplicate, cancelled-by-owner or unconfirmed. |
| `opened-again` | A done fault fix that was opened again (it has a `faultreopen:` entry). The engine opens none. |
| `dependent-still-waiting` | A fix merged and held by the running engine while a ticket still waits on it; the line names that ticket. |

A fix that ended at its last merge is never listed, whether or not the running engine holds the merge yet.

## A fix ends at its last merge

A fault fix is an ordinary ticket: it is done at its last merge. Nothing holds it open for the deploy or the running engine, and the engine never reverts it or opens a done fix again. What waits is the broken ticket: the kv row `faultfree:<fix>` is 0 from the merge and becomes 1 when the running engine holds the merge (the release that holds the merge commit, or a later one; a fix in another repository holds at merge and deploy). Only then does the stopped ticket go on. A merge no release holds starts one, and one alarm is raised after `fixRelease` hours. With no pull request the fix ends unconfirmed (cancelled, never done), or as a duplicate when its result names the ticket that holds the change. A close reason is one of reverted, duplicate, cancelled-by-owner, unconfirmed; a fix that merged records the reason `merged`.

The passes of a fix are still recorded, with no open ticket and no run, once an hour: a pass is a completed run of the broken step, on any ticket, on a version that holds the fix; each run counts once.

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

The same fault on a version that holds an ended fix (a version of the release that holds the merge, or a later one) changes nothing about that fix: no revert, no reopen, no send-back, no owner question. The engine writes a return entry (`faultreturn:<fix>:<record>`), which sets `faults --fixes-held` back to 0, and files one new fix ticket through the normal fix writer. The new ticket names the earlier fix and its pull request, and its broken ticket waits on it. When the normal path already filed a fix for the record, that fix is named instead and nothing more is filed. A record on a version without the fix changes nothing.
