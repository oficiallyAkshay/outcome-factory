# faults

```bash
outcome-factory faults --hours <n> --untyped|--unknown [--config <file>]
outcome-factory faults --closed-early [--config <file>]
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

The engine also names these kinds on the thrown error: `base-moved`, `head-moved`, `diff-unreadable`, `audit-no-findings`, `no-filing-door`, `remote-main-unread`, `worktree-branch`, `not-a-work-tree`, `unknown-repo` and `pr-closed`. A saved commit that is on neither the branch nor main is no step fault: the run goes on and its record has the code `saved-commit-missing`.
| No record | 1 when the window holds no record. |

Owner classes and archived repositories are no engine fault and stay outside. An error nobody has seen has no code yet: it stays `unknown` and is counted, never hidden under a catch-all code.

## faults --closed-early

`faults --closed-early` prints one number: the fault fixes that closed before the fault was shown to be gone. The goal is 0. It reads the database and changes nothing.

| Part | Adds |
| --- | --- |
| Done early | 1 for each fault fix done since the first confirmed one that the confirm check does not confirm and whose close reason is not reverted, duplicate or cancelled-by-owner. |
| Back again | 1 for each confirmed fix whose same fault shows again on a version that holds the fix, with no fix open for it. |
| Unconfirmed with a pass | 1 for each fix that ended unconfirmed and has a pass entry. |
| Still waiting | 1 for each ticket that waits on a fault fix that is merged and held by the running engine. |
| None confirmed | 1 when no fix is confirmed yet. |

## A fault fix stays open

A fault fix the engine filed is not done when its pull request merges. It stays open and watches, with no agent and no slot, and its pull request says "Part of", never "Closes". Its card says "Watching that the fault stays gone".

- The broken ticket waits until the running engine holds the fix: the release that holds the merge commit or a later one, a checkout that holds the commit, or, for a fix in another repository, the merge and the deploy. It runs again as soon as the engine holds the fix, and not before. A merge that no release holds starts one, and one alarm follows after `fixReleaseHours`.
- A pass is the broken step completing on a version that holds the fix.
- The fix is confirmed when a pass on a holding version is `faultQuietHours` old (24), no record of the same fault on a holding version came since the merge, and the test its result names (`faultTest`) is among the merged files. One comment then closes it with the version, the hours and the count of passes. Silence alone confirms nothing.
- With no pass within `faultUnconfirmedDays` (7) of the merge, the fix ends unconfirmed: cancelled, never done. A fix with no pull request ends at once, as a duplicate when its result names the ticket that holds the change, else unconfirmed.
- A fault fix that ends without confirmation has one reason: reverted, duplicate, cancelled-by-owner or unconfirmed. A cancel or close by the owner ends the watch and reopens nothing.
