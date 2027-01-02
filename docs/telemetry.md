# What the daily usage event sends

Outcome Factory sends one event a day, `daily_usage`, and only when you turn usage sharing on. With the switch off, nothing leaves your Mac. Every value is a count, a yes or no, a version or a short word. It holds no name, path, email, ticket title or message text.

Installs and unique users are not fields: each install sends under its own random install id, and the people who read the numbers count the distinct ids.

| Number | Kind | What it is |
| --- | --- | --- |
| `schema` | count | The version of this summary's shape. |
| `diag_schema` | count | The version of the fault report's shape (`engine_fault`). |
| `engine_up` | yes or no | Whether the engine answered when the summary was made. |
| `paused` | yes or no | Whether the engine was paused. |
| `questions_open` | count | How many questions wait for an answer. |
| `install_age_days` | count | Whole days since this install first ran. |
| `tickets.total` | count | How many tickets in all. |
| `tickets.by_stage.new` | count | How many tickets are in each stage. |
| `tickets.by_stage.ready` | count | How many tickets are in each stage. |
| `tickets.by_stage.running` | count | How many tickets are in each stage. |
| `tickets.by_stage.waiting` | count | How many tickets are in each stage. |
| `tickets.by_stage.done` | count | How many tickets are in each stage. |
| `tickets.by_stage.stopped` | count | How many tickets are in each stage. |
| `tickets.by_stage.other` | count | How many tickets are in each stage. |
| `tickets.open` | count | How many tickets are not done and not stopped. |
| `runs_24h.total` | count | How many runs started. |
| `runs_24h.by_state.running` | count | How many of those runs are in each state. |
| `runs_24h.by_state.waiting` | count | How many of those runs are in each state. |
| `runs_24h.by_state.interrupted` | count | How many of those runs are in each state. |
| `runs_24h.by_state.cancelling` | count | How many of those runs are in each state. |
| `runs_24h.by_state.done` | count | How many of those runs are in each state. |
| `runs_24h.by_state.failed` | count | How many of those runs are in each state. |
| `runs_24h.by_state.cancelled` | count | How many of those runs are in each state. |
| `runs_24h.by_state.superseded` | count | How many of those runs are in each state. |
| `runs_24h.by_state.paused` | count | How many of those runs are in each state. |
| `runs_24h.by_state.other` | count | How many of those runs are in each state. |
| `runs_24h.failure_pct` | count | The share of those runs that did not finish well, in whole percent. |
| `pull_requests.opened` | count | Pull requests the engine opened and merged since the install began, and how many are open now. |
| `pull_requests.merged` | count | Pull requests the engine opened and merged since the install began, and how many are open now. |
| `pull_requests.open` | count | Pull requests the engine opened and merged since the install began, and how many are open now. |
| `failures_24h.failed` | count | How many runs of the last 24 hours did not finish well, by state. |
| `failures_24h.cancelled` | count | How many runs of the last 24 hours did not finish well, by state. |
| `failures_24h.paused` | count | How many runs of the last 24 hours did not finish well, by state. |
| `failures_24h.other` | count | How many runs of the last 24 hours did not finish well, by state. |
| `timings_24h.runs_measured` | count | How many ended runs the timings come from. |
| `timings_24h.run_median_ms` | count | The middle run length, in milliseconds. |
| `timings_24h.claim_to_done_avg_ms` | count | The average time from a claimed ticket to done, in milliseconds. |
| `slots.used` | count | How many slots run work now. |
| `slots.total` | count | How many slots there are. |
| `outcomes.total` | count | How many outcomes in all. |
| `outcomes.done` | count | How many outcomes are done. |
| `outcomes.done_24h` | count | Outcomes done in the last 24 hours. |
| `outcomes.done_7d` | count | Outcomes done in the last 7 days. |
| `outcomes.open` | count | Outcomes not done and not stopped. |
| `delivery.done_24h` | count | Tickets done in the last 24 hours. |
| `delivery.done_7d` | count | Tickets done in the last 7 days. |
| `delivery.child_tickets` | count | How many tickets belong to an outcome. |
| `setup.memory_gb` | count | The Mac's memory, in whole gigabytes. |
| `setup.chip` | short word | The kind of chip in the Mac. |
| `setup.tracker` | short word | Where the tickets live. |
| `setup.agent` | short word | Which coding agent does the work. |
| `setup.chat` | yes or no | Whether chat is set up. |
| `setup.repos` | count | How many repositories are connected. |
| `totals.tickets.filed` | count | Tickets filed, done and stopped since the install began. |
| `totals.tickets.done` | count | Tickets filed, done and stopped since the install began. |
| `totals.tickets.stopped` | count | Tickets filed, done and stopped since the install began. |
| `totals.outcomes.filed` | count | Outcomes filed and completed since the install began. |
| `totals.outcomes.completed` | count | Outcomes filed and completed since the install began. |
| `totals.done_when_lines.total` | count | Done-when lines, by state. |
| `totals.done_when_lines.met` | count | Done-when lines, by state. |
| `totals.done_when_lines.not_met` | count | Done-when lines, by state. |
| `totals.done_when_lines.open` | count | Done-when lines, by state. |
| `totals.graph.depth` | count | The deepest outcome tree and the longest chain of blockers, in tickets. |
| `totals.graph.blocker_chain` | count | The deepest outcome tree and the longest chain of blockers, in tickets. |
| `totals.workstreams` | count | How many work streams are set up. |
| `totals.questions.asked` | count | Questions asked and answered. |
| `totals.questions.answered` | count | Questions asked and answered. |
| `totals.runs.total` | count | Runs, by how they ended. |
| `totals.runs.done` | count | Runs, by how they ended. |
| `totals.runs.failed` | count | Runs, by how they ended. |
| `totals.runs.cancelled` | count | Runs, by how they ended. |
| `totals.errors.transient` | count | Errors, by kind. |
| `totals.errors.conflict` | count | Errors, by kind. |
| `totals.errors.checks_failed` | count | Errors, by kind. |
| `totals.errors.billing` | count | Errors, by kind. |
| `totals.errors.refused` | count | Errors, by kind. |
| `totals.errors.silent` | count | Errors, by kind. |
| `totals.errors.fatal` | count | Errors, by kind. |
| `totals.alarms` | count | How many alarms are raised now. |

## The fault event

When the engine meets a fault, it sends `engine_fault`, only when usage sharing is on, and at most once an hour for each cause class and code place. It holds a cause class and a code place in the form `file:kind`, such as `src/git.mjs:stuck`. It never holds a message, a path, a stack, a ticket title or a name.

| Field | Kind | What it is |
| --- | --- | --- |
| `kind` | short word | The kind of fault. |
| `file` | code file | The file of our own code where the fault was met. |
| `line` | count | The line in that file. |
| `function` | function name | The function of our own code where the fault was met. |
| `place` | code place | The code place and the kind of fault, as file:kind. |
| `connector` | short word | The kind of connector that failed to connect. |
| `step_kind` | short word | For a stuck run or a loop: the kind of its open step, a job (code) or an agent. |
| `step` | function name | For a stuck run on a job step: the engine function the step runs, such as github.push. |
| `step_why` | short word | For a loop: why its step was started again, from a fixed list. |
| `idle_minutes` | count | For a stuck run: the minutes since its last progress. |
| `error_name` | short word | For a thrown error: its class, from a fixed list. |
| `error_code` | short word | For a thrown error: its Node error code, from a fixed list. |
| `cause` | short word | Required on every report. Why the step broke: a cause code of the engine's fixed list, or a send-back word for a loop of send-backs. |
| `origin` | short word | Where a thrown error came from: ours (a file of our code is named), outside (no frame of ours), none (nothing was thrown) or unplaced (thrown, but the program could not record where). |
| `mac_version` | version | The version of the Mac app that runs the engine. |

The Mac app's `app_fault` report also requires a `cause`. Its fixed list holds one word for each kind of app fault, mostly the kind word itself (shown, onboarding, engine_crash, engine_exit, node, start, port, missing, update, plus crash, uncaught and slow), and `APP_FAULT_CAUSE` in `src/telemetry.mjs` holds one row for each kind.

Every row of the first table is the `daily_usage` entry of `src/telemetry-allowlist.json`, and every row of the fault table is its `engine_fault` entry. `tests/telemetry-page.test.mjs` fails when this page and those entries differ.
