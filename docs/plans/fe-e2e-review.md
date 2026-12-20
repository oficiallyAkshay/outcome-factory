# Front-end end-to-end review: what to do, why it failed, the design

Status: proposal for the owner, 2026-12-20. No code change. Ticket changes are listed at the end; none are filed yet.

## Outcome first

An outcome that builds screens closes only when two independent agents used the app like the owner and found nothing new. Each agent starts at the first page, reaches every screen by clicks, does the owner's real tasks start to finish, and compares each screen with its approved sketch at the owner's window sizes, in light and dark. It works on a local copy of the live data. A block files a fix ticket. A finding goes to the owner as a question or to a fix ticket, never into a note.

## The case in one paragraph

A social-post desk app was built as one outcome (OSS-3147) of 58 tickets. Every ticket merged green. A pixel check matched all 12 sketched screens within 3 %. A later "full" review read 88 screens with no page error and passed 38 of 38 scripted checks. In the first hour of real use the owner found more than 15 faults: a tab showed the wrong screen, a counter read 0, two screens could not be reached, a picture never loaded, a table nobody sketched appeared, and several screens looked rough. Every check had passed because no check used the app. Each one reached a screen by setting page state and seeded sample data, not by clicks from the first page on data shaped like the live data.

## 1. What we need to do

1. **File the review with the outcome.** When the factory plans an outcome that builds or changes screens, it files the end-to-end review as the outcome's closing child. Nobody has to ask for it.
2. **Give the review agent a real browser on a real copy.** The agent drives a headless browser on this MacBook. It runs the app locally on a copy of the live data, made shape-true and stripped of secrets. Writes go to the copy, never to live posts or live accounts.
3. **Check visually.** Each screen is set beside its approved sketch at the owner's window sizes (390, 768, 1500 wide, and his usual desktop size), in light and dark. A screen that is not in the sketches is a finding.
4. **Check by workflow.** The outcome's plan lists the owner's real tasks ("write a post, schedule it, see it posted, read its numbers"). The agent does each task start to finish and checks the result where the owner would look for it.
5. **Check by click.** The agent starts at the first page and reaches every screen only by clicks and keys. It presses every control and checks that it does what its label says. A screen it cannot reach is a finding.
6. **Re-walk with a second agent.** A second agent, with no access to the first one's notes, walks the app again. The walks repeat until a walk finds nothing new.
7. **Never drop a finding.** A finding becomes a fix ticket or a question to the owner. A check that cannot run files the fix that makes it run. A look change goes to the owner as a question before it ships.
8. **Hold the close.** The outcome cannot close while a walk is missing, failed or has an open finding.

## 2. Why it was so messy

Six root causes. Each one is a rule that allowed it.

| # | Root cause | Where it was allowed |
|---|---|---|
| R1 | **Nothing files a review for a screen outcome.** The `design-review` role exists, but only a person files it. The desk outcome had none until the owner asked. | Nirman `core/ticket-role.mjs` (role list only); no rule in triage or planning files it. |
| R2 | **Only a design-review ticket gets a browser, and it is read-only on live hosts.** Build tickets have no browser. They write "Not run: browser checks" and merge. The review could not write, so every workflow step that saves was "not run: write". The live app sat behind a Google sign-in, so the agent saw little until a review token existed (OSS-3230). | Nirman `core/runbooks/sections/capabilities.md` line 9; front-end `build.md` line 102; front-end `review.md` section 3b. |
| R3 | **A check that cannot run became a note, not a ticket.** The front-end review says a lane that cannot run is one "Not run" line, "never a ticket and never a pass". A plan ruling of 2026-12-06 (not the owner's words) made it general. So the missing ability (a browser that can write on a copy) was never filed. | Front-end `review.md` section 1b, last rule; the 2026-12-06 plan ruling. |
| R4 | **Seeded state counts as proof.** The engine accepts a screenshot of a card "seeded into that state". Sketch-match and the browser tests set page state directly from sample data. Nothing asks how the agent reached the screen, so a screen reached only by state passes while the owner cannot reach it. | `src/seen-review.mjs` (`card: "live" \| "seeded"`); `template/index/review.md` "Lines about something seen"; `src/seen-build.mjs` asks for screenshots and a `mock` line, not a click path. Front-end `review.md` 1b: "Nothing in the battery needs a seeded copy". |
| R5 | **The review checked that pages load, not that the app works.** The battery is lanes of page health: layout, contrast, focus, network, console. No lane does the owner's tasks or presses every control. The Gate checks one widths list and declared themes, not the owner's own window. | Front-end `review.md` sections 1 to 5; the workflow walk is a lab-copy lane kept "read-only part" only (3b). |
| R6 | **The engine dropped the review's owner findings.** The review ended `done` with "Gate: FAIL" and three findings in text. The engine reads findings only from a `findings` list, and asks the owner only when the ticket role is `audit-pick` or a pick-gated role. The review ticket had neither, so the run closed Done and asked nothing. | `src/runner.mjs` lines 405 to 420 (`pickRequired`, `findingsOf`); `src/picks.mjs` `pickRequired`. The Gate line is never read. Filed as OSS-3340. |

Two smaller causes made it worse:

- **One test author, one judge.** The builder wrote the seed data, the tests and sketch-match, and the same seed passed them all. The front-end rule "the reviewer is not the builder" applies to the review only, not to the tests the review trusts.
- **State that lives across tabs.** The wrong-screen fault (the editor shown on the calendar tab) is state carried across tabs. A test that sets the tab state directly can never see it. Only a click path can.

## 3. The suggested architecture

### The parts

```
 PLAN (outcome builds screens)
 ┌──────────────────────────────────────────────┐
 │ Planner files with the outcome:              │
 │  - Tasks list (owner's real tasks)           │
 │  - Sketch map (screen -> sketch, sizes)      │
 │  - Closing child: E2E review (role e2e-walk) │
 └───────────────────┬──────────────────────────┘
                     │ each build ticket
                     v
 BUILD (per ticket, unchanged + one check)
 ┌──────────────────────────────────────────────┐
 │ seen rule: screenshots + mock lines (exists) │
 │ + click path: how each screen was reached    │
 │ CI: tests + sketch-match (exists)            │
 └───────────────────┬──────────────────────────┘
                     │ all build tickets merged
                     v
 REVIEW BENCH (on this MacBook)
 ┌──────────────────────────────────────────────┐
 │ Local copy: app at main + live-shaped data   │
 │   (copied, secrets out, writes stay local)   │
 │ Review token: read+write on the copy only    │
 │ Headless Chrome via DevTools script          │
 └───────────────────┬──────────────────────────┘
                     v
 WALK 1  (agent A)            WALK 2..n (agent B, fresh)
 ┌───────────────────────┐    ┌───────────────────────┐
 │ Click: first page ->  │    │ Same three passes,    │
 │   every screen,       │    │ no notes from A.      │
 │   every control       │───>│ Repeat until a walk   │
 │ Workflow: each task   │    │ finds nothing new.    │
 │ Visual: Hastkala +    │    └───────────┬───────────┘
 │   sketch beside shot, │                │
 │   sizes x light/dark  │                │
 └───────────┬───────────┘                │
             v                            v
 FINDINGS (engine)
 ┌──────────────────────────────────────────────┐
 │ fault   -> fix ticket (one fix writer, dedup) │
 │ look    -> owner question with before/after   │
 │ block   -> fix ticket for the missing ability │
 │ Gate line read: FAIL is never Done            │
 └───────────────────┬──────────────────────────┘
                     v
 CLOSE: outcome closes only with 2 clean walks
        on the merged main and no open finding
```

### What runs when, and what blocks

| Part | Lives in | Runs | Blocks |
|---|---|---|---|
| Tasks list and sketch map | The outcome ticket, written by the plan | At planning | A screen outcome with no tasks list is sent back at triage. |
| E2E review ticket | Filed by the engine as the outcome's closing child | After the last build ticket merges | The outcome close. |
| Click path in the build `seen` rule | `src/seen-build.mjs`, `template/index/build.md` | Each build that changes a screen | That build's merge: a screen with no click path goes back once, then blocks. |
| Review bench | A new review runbook step on this MacBook | Start of each walk | The walk. A bench that cannot start files a fix ticket. |
| Walks | Review runbook (Hastkala + new walk lanes) | Walk 1, then walk 2 and on | The outcome close. |
| Findings handling | `src/runner.mjs`, `src/fixes.mjs` (one fix writer) | End of each walk | The walk ticket: a Gate FAIL or a finding never ends Done. |

### Reused, not rebuilt

- **Hastkala battery** for the visual lanes (layout, contrast, themes, focus, network), as rule C72 asks.
- **Review token pattern** (OSS-3230): a short-lived cookie. Point it at the local copy and let it write there.
- **Headless Chrome** through a DevTools-protocol script, as the front-end review already says.
- **Sketch-match** for pixel distance per screen. It stays in CI. The walk feeds it shots reached by click, not by state.
- **The engine's `seen` and `Mock:` rules** for screenshots and difference lines. They gain a "reached by" field.
- **One fix index and one fix writer** (merged 2026-12-20) for deduplicated fix tickets.
- **Owner questions with pictures** (pick per finding, before and after images).

### New, and why nothing existing covers it

| New part | Why the existing parts do not cover it |
|---|---|
| **Engine files the E2E review for a screen outcome** | No rule files any review. The `design-review` role is only a label. |
| **Review bench: a local, writable copy on live-shaped data** | Design reviews are read-only on live hosts by rule. Seeded sample data is what hid the faults. Writes on live posts are forbidden. A local copy is the only place both conditions hold. |
| **Click and workflow walk lanes** | Hastkala and the front-end battery check page health. No lane reaches screens by clicks or does a task start to finish. |
| **"Reached by" on every screenshot** | `seen` accepts a seeded card and never asks how the screen was reached. |
| **Second-agent re-walk until nothing new** | Today one review runs once. The skeptic re-run checks findings, not missed screens. |
| **Gate line and text findings read by the engine** | `pickRequired` ignores a review ticket's findings unless its role is an audit pick. |
| **Block files a fix ticket** | Front-end review 1b says the opposite. |

## 4. Tickets, in build order

Already filed: NIR-2168 (Hastkala review plus two-agent end-to-end walk, close held until both pass), NIR-2169 (a block files one fix ticket, never a "not run" line), OSS-3340 (owner findings from a build are asked, never dropped). All three are under OSS-3366.

| Order | Ticket | Action | What it does |
|---|---|---|---|
| 1 | **OSS-3340** | Keep; widen | Read the `Gate:` line and text findings of any review or walk ticket. A FAIL or a finding never ends Done. Each finding goes to a fix ticket or an owner question. First, because without it every later walk can still be dropped. |
| 2 | **NIR-2169** | Keep; widen | Change front-end `review.md` 1b and `capabilities.md`: a lane that cannot run files one fix ticket for the missing ability (deduplicated through the fix index). Retire the 2026-12-06 plan ruling in writing. |
| 3 | **New: review bench** (OSS) | Add | A runbook step that starts the app at main on this MacBook against a secret-free copy of the live data, with a read-and-write review token scoped to the copy. Generalise the OSS-3230 token. |
| 4 | **New: "reached by" in `seen`** (OSS) | Add | `seen-build` and `seen-review` take `reachedBy: "clicks" \| "state"` and the click path. A screen line is met only with `clicks` on `live` or copy data. `seeded` stays allowed only for states the copy cannot hold, and says so. |
| 5 | **New: tasks list and sketch map in the plan** (NIR) | Add | The plan template for a screen outcome holds the owner's tasks and a map of screen to sketch to window sizes and themes. Triage sends back a screen outcome without them. |
| 6 | **NIR-2168** | Keep; split | Split into (a) the walk lanes in the front-end review (click, workflow, visual at the owner's sizes in light and dark) and (b) the second-agent re-walk until nothing new. Depends on 3, 4, 5. |
| 7 | **New: engine files the walk and holds the close** (OSS) | Add | When an outcome's tickets change screens (the existing `SCREEN` test), the engine files the walk ticket as its closing child and holds the outcome open until two clean walks on merged main. |
| 8 | **OSS-3366** | Keep | The parent. Its Done-when lists 1 to 7. |
| 9 | **OSS-3361, OSS-3365** | Keep; move after 7 | Re-audit and find-and-fix of the desk app. Run them as the first real use of the new walk, so they test the design too. |

Two owner calls are kept as rules in this design and need no new question: the factory, not a hand session, runs the walks; and a look change goes to the owner as a question before it ships.
