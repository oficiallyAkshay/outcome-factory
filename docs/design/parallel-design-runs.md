# Parallel design runs

How the design job starts many helpers at once. The engine and the job service start them in code; no agent chooses to.

Built so far: the helpers of `draw` and `judged`, on every machine. One agent reviews all screens, and one more does the final pass.

A failed review names each fault with its screen. Then only the faulty screens get a helper, all at once. A dropped direction draws every screen again. A fault with no known screen, or later words of the owner, leave the drawing to the step's own agent. A review or a final pass that lists a required check as not run (`design.notRun`) runs again and never passes.

On another machine, a helper that mends a screen first brings in its folder and the shared style from the run's ref. It uses `git archive`, so helpers side by side need no lock of the git index. The step's agent brings in every other file and leaves the mended folders as they are.

## The steps

1. `brief` agrees the direction and lists the screens: `design.screens`, each `{ id, name, what, states }`. It draws nothing.
2. `draw` starts one helper for the shared style, then one helper for each screen, all together. The helpers take no pictures. Then one agent captures all screens, joins them and checks that they agree.
3. `review` is one fresh agent over all screens. It opens the pictures of that capture.
4. `judged` (code) sends each fault back to the helper that owns its screen. The other screens are not drawn again.
5. `final` is one full pass by a fresh agent over all screens together, with the same pictures. It runs after the last fix, also when no fault was found. A fault there goes back as in step 4, and then `final` runs again.
6. `seal` and `ask` work as before: the owner's look question comes last.

A brief that lists one screen gets one helper and the same capture, with no style helper. A brief that lists none is drawn by one agent.

## One capture

A screen is the page `.report/design/<id>/index.html`, and it answers `?state=<name>` for each listed state. The drawing helpers are told these names. The step's agent runs `node "$OF_CAPTURE"` once for all screens (`cell/receiver/capture.mjs`). It saves a picture of each state at 390 and 1500 wide under `.report/design/shots/`, with the faults a machine can measure. A newer capture of a screen replaces its older one.

A capture that cannot run, for example where there is no browser, loses nothing: the drawn pages stay, and the agent takes the pictures itself and says why.

## Many checkers: measured and dropped

A review with one checker for each check on each screen, then a judge, was built and measured. It was slower than one reviewer: 3.56 to 5.70 minutes against 1.11 to 2.39. It also missed a real fault that the single reviewer found in 2 of 3 runs. So it was removed.

## One job, many helpers

A run has one branch and one place. So the helpers of a step run inside that step's one job, in its one checkout, and take one slot. `cell/receiver/fan.mjs` starts them. The job service (a Railway cell, or a Mac) and the engine's own direct start both use it.

A job carries `fan: { at, nodes, mainAfter? }`. A node is one helper:

| Field | Meaning |
|---|---|
| `id` | Its name, such as `draw:home` |
| `prompt` | All it is told |
| `model`, `minutes` | Its model, and its time limit (10 when left out) |
| `after` | The helpers it waits for. Their answers are added to its prompt. `main` is the step's own agent |
| `keeps` | The folders it writes, kept with its answer |
| `optional` | The step can go on without it |

Fan-out: a helper starts as soon as each one in its `after` ended well and one of the `at` places is free. Join: the step's own agent starts when every required helper it waits for ended well, and reads their answers.

A required helper that failed, ran out of time or could not start is "not run". It is tried once more. If it still did not run, the step fails with its name, and the engine tries the step again as it does for any failed step. A review with a check that is "not run" can never pass. A check that does not apply to a screen gets no helper, so it blocks nothing.

## Limits

- **Accounts.** The job service starts each helper with `poolshark run`, as it starts a step, so Pool Shark picks an account for each one. When it says that no account has room (exit 3), the helper waits and asks again; that is no failed try. A step that the engine starts itself uses one account for all its helpers.
- **Slots.** One job, one slot.
- **Helpers at once.** `at`, 8 when left out.
- **Browsers.** Helpers do not get the signed-in browser. Pictures come from the one scripted capture.
- **Nothing extra to install.** A helper needs what a step needs. No helper command of the owner's own setup is used.

## Restarts

Each finished helper is kept on the machine that ran it, in the state folder: its answer and the folders it `keeps`. The key is a hash of the run, the prompt, the model and the answers it was given.

- **Planned restart (an update).** The job process goes on, and so do its helpers.
- **The job process ends (a crash, a restart of the machine).** The step starts again. A finished helper is read from the state folder and does not run again. A helper that was cut off starts again.
- **The step moves to another machine.** Nothing is kept there, so its helpers run again.

The same key means that a screen with the same pictures is not checked twice, and that a changed screen always is.

## Older job services

`GET /version` says `fan: true`. The client sends no step with helpers to a job service that does not say so, and the run goes to its next place.
