# Review: runs withdrawn by "the order changed" (2026-12-11 to 2026-12-12)

The engine's text log was rotated at the engine restart of 01:58 ET, so this review reads the engine database instead: each run that
ended with the reason `withdrawn`, and, for the 40 to 150 seconds before it, every run start and end, every stage change, every new
ticket and every agent step that went back to work. Times are Eastern.

## Counts

| Window (ET) | Engine | Withdrawn runs |
|---|---|---|
| 19:00 to 23:56 on 12-11 | before pull request 223 | 52 |
| 00:02 to 01:58 on 12-12 | with pull request 223 | 33 |
| 01:58 to 02:00 on 12-12 | with pull request 232 | 1 |

Engine restarts in the window (the run counter starts again at 1): 23:54, 00:02, 00:17, 00:59, 01:06, 01:42, 01:55, 02:00.

## What the start plan and the withdraw plan disagreed on

A build is started by the start plan, which counts every working run as a used slot and offers only the free slots. It is withdrawn by
the withdraw plan, which lets every working build compete again with every ready ticket. A withdrawal with no change of order or slots
is a case where the two plans disagree. Three such cases were in the code:

1. **An outcome's own run resumed at once.** A waiting run of a ticket that has children resumed with no slot check, even when its
   children were all closed and it went back to agent work. The withdraw plan then counted it as running work above the builds.
2. **A waiting run sent back to its agent step (a redo) held a planned slot.** The withdraw plan counted it as running work; the start
   plan did not count it and gave its slot to a new build. When the redo run resumed, or on the next withdraw pass, the lowest build went.
   A run whose pull request checks failed is sent back this way.
3. **An outcome review that became ready competed in the withdraw plan** while its own children still held it in the start plan.

## Each withdrawal checked against the timeline

| Time | Withdrawn | What happened just before | Cause |
|---|---|---|---|
| 00:03:07 | build | 00:02:49 a review and the build started into the free slots; 00:02:51 the outcome review that was in redo (its apply step sent back) resumed with no slot check | case 1 |
| 00:05:35 | build | 00:05:27 two new tickets were filed and started; 00:05:29 a run with a pull request woke to merge | not measurable: the database keeps no step history, so which waiting runs were in redo at 00:05 cannot be read; case 2 is the only path left once a new ticket starts into a free slot |
| 00:05:43 | build (new ticket) | the start plan started it 16 s before and started another build 5 s before | case 2 (as above) |
| 00:19:35 | build | 00:18:11 another build's run went back to waiting in redo; 00:19:30 an outcome review started into the slot of a build that merged | case 2 |
| 00:26:26 | build | a new ticket was filed and started at 00:25:36 | a new ticket (real), or case 2 |
| 00:35:08 to 00:42:39 | 7 builds | each followed by a start of another build or a review within 10 s; reviews and reports in redo at 00:38:44 | case 2; the owner also moved an outcome and filed new tickets in this window (real) |
| 00:45:18 to 00:55:13 | 3 builds, 1 review | new tickets filed at 00:45:03, 00:46:12 and 00:48:08 | new tickets (real) and case 2 |
| 01:02:27 | 2 builds | 01:02:21 their agent steps had just started; 01:02:26 two more builds started | case 2 |
| 01:06:34 | 2 builds | a new ticket was filed at 01:06:34 | new ticket (real) |
| 01:43:35 to 01:47:47 | 5 builds | 01:44:06 a run's pull request checks failed and its run went back to its agent step (redo); 01:44:09 a review and a build started and the redo run resumed; 7 s later three builds were withdrawn | case 2 |
| 01:56 to 02:00 | 3 builds | a build started at 01:57:33, 4 s before a withdrawal | case 2 |

## The fix

- A waiting run that goes back to work that holds a slot resumes only into a free slot, through the start plan (it competes there like a
  new start). A wake, a retry or a redo never withdraws a running build.
- An outcome's own run that its open children hold, a filing run and a report run go on at once and hold no planned slot.
- The withdraw plan counts no waiting run, no filing or report run, and no outcome review that is not running.

The test `a review in redo, own runs and a retry waking with every slot full withdraw no build` replays the 00:03 case.

## Left to measure

The done-when of three hours of normal use with every withdrawal mapped to a change of order or slots can be read only after this change
is live. Read it from the database the same way: `SELECT ended, ticket FROM runs WHERE end_reason='withdrawn'`, each against the
outcome order and slot changes in the minutes before it.

## Second review: two runs in a one-slot lane (2026-12-12, 02:43 to 03:10 ET)

After the fix above, the audits lane (1 slot) still ran two or three reviews at once and withdrew most of them. The database shows
the same sequence each time: a review's agent step ends, its apply step judges its Done-when line at wait (a watched outcome), and
about 0.5 s later another review starts in the same slot; the review then files its child outcome and ends as withdrawn.

1. **The withdraw plan withdrew a review in its apply step.** Judging the line at wait makes the outcome held by its watch. The
   withdraw plan asks whether a running ticket would be ready now, so it withdrew the review, whose agent work was done.
2. **A withdrawn run held no slot while its job ended.** The run is `cancelling` until its job sees the stop and ends (2 s for an
   apply step that files to the tracker). The start plan counted only `running` runs, so it gave the slot to the next review at once.
   That review was withdrawn in turn when the child outcome's head, filed before its tickets, briefly outranked it.

The fix: a run whose agent work is over (every agent step of its runbook done) is never withdrawn, and a `cancelling` run holds its
slot in the start plan until its job has ended. The test `a one-slot lane where a running review files a child outcome across an
engine restart runs one run at a time and withdraws none` replays it.
