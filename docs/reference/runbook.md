# runbook

```bash
outcome-factory runbook check
```

Checks that every named step, wait, runbook and filed blocker exists and that there are no cycles. It exits 1 on the first list of problems.

## Board facts for a step on another machine

An agent step may carry `"needs": [...]`: what it needs of the place it runs on, by name, such as `["signed-in-browser"]`. The run goes only to a place that has every name ([where a run may go](lanes.md#where-a-run-may-go)).

An agent step may carry `"facts": [...]`. When the run's step goes to another machine (a remote slot or a Railway cell), the engine reads these facts, read only, and gives them in the step's prompt. The step then needs no door into the engine.

| Fact | What the step reads |
| --- | --- |
| `status` | the ticket counts by stage, the guard reason and the stopped tickets |
| `alarms` | each open alarm: key and text |
| `cells` | the runs on each kind of cell and each Railway cell's state |
| `ticket:<id>`, `outcome:<id>` | that ticket with its children and the newest 40 runs of both |
| `settings:<name>,...` | the settings named, from `remoteSlots.slots`, `remoteSlots.timeoutMin`, `remoteSlots.downSec`, `remoteSlots.guard`, `remoteSlots.steps`, `burst.cells`, `burst.maxCells`, `model`, `models`, `promptBudget` and `limits` |

A token, a secret, a key, a password or the whole settings file is never given: that name is refused, the prompt says why, and nothing of it is read. The text is masked like each other text that leaves. A step that must change or run something on the engine's machine still goes there.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)

## The design runbook

The `brief` step picks one of four paths and names it in `design.path`.

| Path | When | What runs |
|---|---|---|
| Audit, report only | A review or audit of something that exists, with `Owner review: yes` or no such line | `brief`, `audit`, `report`. The owner picks the fixes. |
| Audit, auto-fix | The same, with `Owner review: no` | `brief`, `audit`, `report`. The run files the fixes, then a report-only audit that waits on all of them. |
| `change` | A screen that exists | `brief` also saves today's screen (its running page and a picture). The drawing changes that saved page. Then `draw` through `report`. |
| `new` | A screen that does not exist | `draw` through `report`. |

The nearest `Owner review:` line decides, on the ticket or on one above it. An audit run changes no code, opens no pull request and asks no look question. A brief with no path, as older runs wrote, draws.

A line `Redesign: yes` on a ticket, or the word redesign in its title, lets a drawing change the layout of a screen that exists. It must keep the app's own style and real content, but not the structure of today's page. `Redesign: no` turns that off.

A line `Restores: <the approved look or rule>` on a ticket marks a small fix. The ticket stays on the build job and merges with no question about its look, unless it says `Owner review: yes`. The page reviewer checks that the change only restores the named thing. A line that names nothing does not count.

`template/runbooks/design.json` runs design work as steps: `brief` (rules read, approved work studied, real references, platform standard), `draw`, `review` (a fresh agent that did not draw), `judged` (a code step: a failed review goes back to `draw`, each fault with its screen), `final` (a fresh agent checks the whole change area after the last fix), `seal` (the engine hashes the pictures of the final pass), `ask`, `build` (the designer builds the picked look in the real page and commits), `match` (a fresh agent compares the full page with the pick) and `matched` (a code step: nothing lands without a passed match, and a failed one goes back to `build`), then `look`, `land` and `landed` (the build job's own landing steps, run only when the run left commits that main does not hold). Each agent step reports its part in the `design` field of its RESULT line. In a run of this runbook the engine refuses a look question unless the brief, the reference board and a passed review of exactly the question's pictures are held, and it names what is missing. A picture changed after the review has another hash and needs a new review. Each path the draw step names in `design.pictures` must be a kept picture file: a missing one, or an HTML page, sends `draw` back before any review runs, once for each set of missing files. The review names every fault in one round, and from the second round it is given the faults the newest five rounds named. It puts them in two lists. `design.faults` block: the owner cannot judge the look, his words are not followed, text cannot be read, a control is missing or cannot be used, a required state is missing, or an accessibility failure. `design.minor` does not block: a review with only minor faults passes, the seal keeps the list, and `build` is told to fix them. A failed review goes back to `draw`; after three failed reviews of one direction the send-back says to drop it and draw a new idea. When the owner has answered a look question of the ticket, it says to keep the layout he saw instead. The question carries one line of the steps that ran. One approval is enough: a pick at `ask`, then a passed match, lands with no second question at `look`; with no pick, or with words or a note after it that ask for a change, `look` still asks. Words beside a pick that ask for a change go back to `draw`, so the new pictures are reviewed, sealed and asked again before `build`. A plain refusal ends the ticket with nothing built or merged; a skip approves nothing and leaves it open. Every board takes this job by default, from the engine's own copy when its runbooks folder holds no `design.json`; `designJob` in the tracker config names another job, and a `job:` label wins. It is taken for a ticket whose text asks a person to pick a look. Any other ticket of the default job whose text names a page is read once, by one cheap model call, before its first step; one that changes what a person sees ends that run and starts again on the design job, with a note on the ticket. One audit ticket whose title says design, look, UI or the design skill's name takes this job too, with no model call. A `job:` label, any other audit, a round, a gate, a revert and a small fix (`Restores:`) are never moved. Every design step is given the owner's own words from the ticket, and, when `adapters.agent.designSkill` names a skill, is told to load it first.

One agent session works through a design run: `brief`, `draw`, each fix, `ask`, `build` and `land`. A failed review goes back to that session, and it edits only the faulty screens. Helpers draw only the first drawing of two screens or more, and a dropped direction. `review`, `final` and `match` are a fresh session each time.

The `brief` step sets the area once: every screen of the product, the changed parts, the affected parts and the requirements. The first review checks the whole change area against each requirement and answers each one with `met`, `not met` or `later`. `later` is for what only the owner or a later step can settle, such as his yes: it never fails a drawing, and the owner reads it under his question. A review after a fix looks at the fix and what it affects. The `final` pass looks at the whole change area. The capture retakes only the screens that changed. Before a review, the engine refuses a mock page, a picture with no source and a made-up background ([parallel design runs](../design/parallel-design-runs.md)).

A page changed inside a normal build keeps the build job. Its runbook holds `pagebrief` (runs when the ticket text names a page), `pagereview` (runs when the branch changes a file that draws; a fresh agent reviews it) and `pagecheck`, which sends the build back to `make` until the brief, the reference board and a passed review are held.

### Requiring the design method

A board may set `designMethod` in the config: `version`, `full` and `short` (the step names a look must show on each path), `extra` (more step names for one kind of work: `site`, `app`, `mark` or `other`; they count on the full path only) and `kinds` (for `site`, `app` and `mark`, the `words` of the ticket text and the `paths` prefixes of changed files by which the engine sets the kind; any other work is `other`). Each design step, and a page changed inside a normal build, reports `design.method` in its RESULT line: `{ "version", "kind", "path", "steps": [{ "name", "ok", "file" }] }`. The engine sets the kind and the path itself: the path is short only for a change to an existing page that adds no page, screen or new look. A look question, and the merge of a change that alters something seen, is refused while a required step is missing, failed or shows a file that is missing or empty, or while the report names another kind or path or an unknown kind. The refusal names the step and writes no entry. A question that shows a design as a picture or a link has `look: true` in its body. Just before such a question or merge, the engine writes one `design-run` entry: `{ complete, version, kind, path, steps: [{ name, ok, file }], machine }`; `complete` is false for a look that passed without the full method. With no `designMethod`, nothing changes and no entry is written.
