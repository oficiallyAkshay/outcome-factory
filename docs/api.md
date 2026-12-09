# The API

`outcome-factory serve` starts the API on `http://127.0.0.1:<port>` (port from the config, 7420 by default).
The full contract is in [openapi.json](openapi.json) (OpenAPI 3.1). A test checks that it lists exactly the routes the server has.

## Routes

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/api/version` | `{ version, api }`: the engine version and the API version (`info.version` in openapi.json). The API version goes up when a route is added or changes. A page names the lowest API version it needs, and the app checks it against the engine that answers. |
| GET | `/api/update` | `{ version, latest, available, auto }`: whether a newer engine is released, and whether this engine installs updates on its own. A good check is kept 5 minutes. |
| POST | `/api/update` | Install a newer engine now, even when auto is off: `{ state, version?, error? }`. On `installed` the engine restarts on the new version right after the answer; running jobs keep running. |
| PUT | `/api/update/auto` | `{ "auto": true \| false }` turns automatic updates on or off for this run (`400` on another value). An app that runs the engine owns the switch; it also sets `OF_UPDATE_AUTO=0` or `1` at start. |
| GET | `/api/tickets` | Tickets, highest rank first. Paged. Each ticket carries `explain` (its waiting reason), `priority` (the tracker's: 0 none, 1 urgent, 2 high, 3 normal, 4 low) and `team` when the tracker gives one. Every ticket carries its computed `lane` (null when none takes it) and `run_lane`, the lane or pool stamped at its last run start; `GET /api/tickets/:id` and the stream send the same shape. An outcome ticket also carries its `order` (its position from 0 inside its lane). Each ticket carries `lines`: its Done-when lines (see below); `line`: the Done-when line (from 1) of its outcome that it serves, or null; and `now`: what its open run (running or waiting) is doing, `{ run, step, label, state, at }` for the run's newest running or waiting step (`label` is the step's runbook label, such as `Writing the change`, or null), or null. |
| GET | `/api/tickets/:id` | One ticket with its Done-when `lines`, entries and runs. `?limit=` and `?offset=` page the entries and the runs (default 1000 each); their totals are in `x-entries-count` and `x-runs-count`. |
| GET | `/api/tickets/:id/why` | `{ ticket, why, explain }`: one plain line on why the ticket is not starting, such as `3rd in web, 2 slots`, `Blocked by ABC-9, ABC-12`, `Blocked by ABC-9` or `Waits for your answer`. |
| POST | `/api/tickets/:id/notes` | A note from the UI. It becomes a `note` event on the ticket. A key used again for another ticket or text answers `409` `idempotency_conflict`; the same request answers `200`. The same holds for `POST /api/events` and `POST /api/goals`. |
| PUT | `/api/tickets/:id/line` | Set the Done-when line a ticket serves: body `{ "line": <whole number from 1> }`, or `{ "line": null }` to clear it. The field is the engine's, so a ticket of any source accepts it (`POST /api/events` refuses a tracker ticket), and a tracker pull never clears it. Answers 200 with the ticket (the `GET /api/tickets/:id` view, with `line`) and moves the change counter. An unknown ticket answers 202 `{ "pending": true }` (a filer that made the ticket in the tracker can call before the next pull): the line is kept for 7 days and applied when the ticket first arrives, if its outcome has that Done-when line (else it is dropped and logged); `null` for an unknown ticket clears a pending line. 400 when `line` is missing or not a whole number from 1 or null, when the ticket has no outcome or parent to serve (code `no_outcome`), or when its outcome has no Done-when line with that number (code `no_line`). Clearing with null needs neither. |
| POST | `/api/tickets/:id/restart` | Restart a stopped ticket: it becomes `ready`, so a new run can start (`outcome-factory restart <id>` does the same). Answers the ticket; a repeat on an already open ticket answers it again (200). 409 when it is done. |
| GET | `/api/questions` | Questions as records, oldest first: one row per ticket and round with the typed body (`text`, `choices`, `class`, `suggestion`, `evidence`, `attachments`), `at`, `answered` and `answer` (`{ choice, text, at }`, or null). `?state=open\|answered\|all` (default `all`), `?ticket=<id>`, paged (`limit` default 100, `offset`, total in `x-total-count`). 400 on another state. |
| POST | `/api/tickets/:id/answer` | Answer an open question: `{ round, choice, text }`. Recorded as it is, with no agent reading it. See [Questions](#questions). |
| GET | `/api/blobs/:hash` | One stored file, such as a picture on a question, by the SHA-256 of its bytes. Needs no token: the hash is the capability, so a link in a tracker comment works. Served with `nosniff` and a sandbox CSP; only png, jpeg, gif and webp show inline, every other type downloads. The bytes never change. 404 when there is none. |
| GET | `/api/runs` | Runs, newest first. Paged. |
| GET | `/api/runs/:id` | One run's record: the run with `steps` (each step: `run`, `id`, `state`, `attempts`, `output`, `at`, `label`: its label in the runbook the run started with, or null; a reader that connects late reads them here instead of the stream), `model`, `account`, `cost` (US dollars), `tokens`, `repo_commit` (the commit it started from), and `ci_minutes` and `ci_cost` (US dollars): the CI its pull requests used, added once their checks finished (null before); `inputs`, the content hash each step used last for each input (`runbook`, `rules`, `brief`, `lessons`, `merges`: the pull requests merged in the last 14 days on the paths the ticket names; `command`: a code step's supplied command); and `changed`, each input whose hash changed when the run resumed (`{ step, role, from, to, at }`). 404 for an unknown run. |
| POST | `/api/runs/:id/cancel` | Cancel a run: a running job stops and the run ends `cancelled`. Answers the run, as `GET /api/runs/:id` gives it. A repeat on a run already `cancelling` or `cancelled` answers 200 with it. 409 when it ended another way, 404 when there is no such run; both use the error shape. |
| GET | `/api/lanes` | `{ key, lanes: [{ id, values, slots, used, mode, catchAll? }], pools: [{ id, jobs, slots, used, mode }] }`. `key` is `repo` or `team`. `mode` is `live`, `plan-only` or `off`. |
| PUT | `/api/lanes` | Save lanes and pools to the config file. The body is the GET answer without `used`. A lane or pool keeps its saved mode; a new or renamed id starts `plan-only` (go live with `POST /api/lanes/:id`, which checks the cutover gate), except in a config file with no lanes yet. `400` with a reason on a value in two lanes, mixed key kinds, two catch-all lanes, or a config file that holds a lane by outcomes (edit that file by hand: the editor would drop its outcomes); `409` when the engine has no config file, and `409` with code `cutover_gate` when a value or pool job joins a live lane or pool it was not in before, or leaves a plan-only or off lane or pool (or one that is removed) and so falls to a live catch-all lane or runs live (set the target `plan-only` first, then go live with `POST /api/lanes/:id`). |
| POST | `/api/lanes/:id` | Set one lane's or pool's mode: `{ mode, force? }`, written to the config file. `400` on another word, `404` on no such lane or pool, `409` when the engine has no config file. Going `live` from another mode always needs the lane's cutover gate met (see `outcome-factory compare`; with no incumbent file nothing is measured, so the gate is not met). Each decision is recorded as a `cutover` entry under ticket `lane:<id>` with the measured numbers, and `force: true` is recorded as `forced`. A lane the config file turns live on a hot reload goes through the same gate and stays in its old mode when it is not met. Otherwise `409` with code `cutover_gate` and `details` `{ lane, engine, incumbent, minDone, ok, why }`, unless `force: true`. |
| GET | `/api/outcomes` | Every outcome (a row of the outcomes table that has tickets, in its order; `id` is the outcome key, such as the project name), paged (`limit` default 100, `offset`, total in `x-total-count`), as `id`, `head` (the head ticket id or null), `lane`, `order`, `members`, `done`, the head ticket's fields (`title`, `stage`, `rank` and the rest) only when `head` is not null (an outcome pulled before its parent has none), plus `order`, `lines`, `rounds` (review rounds since the owner last said go on), `released` (the release entries) and `children` (`{ total, done, ids }`). |
| GET | `/api/outcomes/:id` | One outcome in the same shape. The id is the outcome key; a head ticket's id also names its outcome. `404` when the id names neither. |
| PUT | `/api/outcomes/:id/place` | Place an outcome. `{ before: <id> }` or `{ after: <id> }` moves it next to that outcome of the same lane in one atomic write (one drag is one request; `400` for itself, another lane or two keys, `404` for an unknown id). `{ order }` is the older raw sort key (a global key, not the position the reads show). Answers the outcome, the same view `GET /api/outcomes/:id` gives. `400` when none of `before`, `after`, `order` is sent, when `order` is not a whole number or outside 0 to 9999, or when the body has a `wave` (waves are removed). |
| GET | `/api/next` | What the router would start next. Paged (`limit` default 1000, `offset`, total in `x-total-count`). |
| GET | `/api/alarms` | The open engine alarms, newest first: `{ key, ticket, text, count, first, last, change }`. A failed tick of a Done-when line, a failed release of a blocker, and the tracker pull or push after 5 failures in a row (`tracker:pull`, `tracker:push`; the next success clears it). A tick or release alarm clears when its retry succeeds. A repository's billing hold (`billing:<repo>`; it clears when the owner answers). Paged (`limit` default 1000, `offset`, total in `x-total-count`). The stream sends each change as an `alarm` message; a cleared alarm arrives with `count` 0: the tracker and billing alarms clear as stated, and a tick or release alarm clears when its retry succeeds. |
| GET | `/api/stats` | Counts by stage, slots used per lane and pool, `capacity_until` (the time every account is exhausted until, or null; while it holds, `explain`, `why` and `/api/next` say starts wait for capacity), `guard` (why new runs wait: busy or low disk, or null; a change of either sends `config`), claim-to-done times, `stopped` (each stopped ticket, newest first: `{ id, kind, class, error }`, its stop's error kind, the owner's class and error), and `tracker` (last success, last error and failures in a row for the tracker pull and push). |
| GET | `/api/stream` | Live changes as Server-Sent Events. |
| POST | `/api/goals` | Type a goal (`{ text, repo?, key? }`). It becomes a ticket `G-<n>` that runs the outcome review. A `key` (or an `Idempotency-Key` header) makes a retry return the same goal with 200. |
| POST | `/api/planner` | Plan an outcome in chat (`{ outcome, message, history }`). One agent call answers with a reply, follow-up questions, new done-when lines, a plan and lessons. The lessons are kept as proposed lessons (source `planner`). 501 with no agent; 502 when the agent fails; both carry `code` (`not_implemented`, `bad_gateway`). |
| POST | `/api/planner/stream` | The intake chat of the New outcome page (`{ outcome, messages }`, AI SDK UI messages). Answers as an AI SDK UI message stream (protocol v1, header `x-vercel-ai-ui-message-stream: v1`): a text part, then an `askQuestion` tool part (`{ question, choices }`) while the outcome is unclear, or a `proposeOutcome` tool part (`{ title, lines, plan }`) once it is clear. An agent failure is an `error` chunk. 501 with no agent; 400 with no user message. |
| GET | `/api/lessons` | Lessons, newest first: `[{ id, text, scope, repo?, board?, status, sources, level, history, at }]`. `level` is where it came from: `runbook` (imported from a file), `you` (the planner chat, or no source) or `review` (the runs that taught it); `history` is its status changes, oldest first: `[{ at, status }]`. `scope` is `all`, `repo` or `board`, with the name in `repo` or `board`; `status` is `proposed`, `kept` or `retired`; `sources` names the runs or files it came from. `?scope=` (`repo` or `repo:<name>`) and `?status=` filter; `400` on another status. `?limit=` (1 to 1000, default 1000) and `?offset=` page it; the total is in `x-total-count`. |
| POST | `/api/lessons/:id` | Keep or retire a lesson, or change its text: `{ status?, text? }` (an empty text is ignored). A kept lesson goes into every run of its scope. A new text goes through the one lesson rule (12 to 300 characters, no private word, not another lesson's text) and the lesson id becomes the hash of the new text. 400 on another status or a refused text; 404 when there is no such lesson. |
| GET | `/api/config` | The engine's settings from `outcome-factory.json`: `{ paused, companions: { agent, logins, cleanup, resources } }`. A companion is the helper program chosen for that role; `null` when none is set. 409 when the engine runs without a config file. |
| POST | `/api/config` | Change some settings: `{ paused?, companions? }` (a companion object changes only the roles it names). The file is checked against `schemas/config.json` and written whole; the engine reloads it without a restart (`paused` takes effect at once, and the route tells the controller itself, so a reload that fails on an unrelated runbook cannot drop it; the why and next answers use the pause the controller holds; `companions` is a `job` key, so it reaches job processes only, while the controller's own agent keeps its boot preset until a restart). Answers the new settings. 400 on an unknown key or a refused value, and nothing is written. |
| GET | `/api/roles` | The companion roles: `[{ role, name, question, tools: [{ id, name, recommended, installed, install }], chosen }]`, one per role (`agent`, `logins`, `cleanup`, `resources`). The tools are the engine's own companion tools and the entries of the config's tools file that name the role (`{ name, role, check?, install?, recommended? }`); `chosen` is the config's companion for the role. |
| POST | `/api/roles/:role` | Record the tool chosen for a role: `{ tool }` (`null` clears it), written to the config's `companions`. 400 when the role does not offer that tool; 404 on an unknown role. |
| GET | `/api/metrics?ticket=<id>` | The measured values of a ticket's done-when lines: `[{ line, text, value, at }]`, the newest value of each line that has one, in line order; `[]` when none is measured. 400 with no ticket; 404 when there is no such ticket. |
| GET | `/api/integrations` | The companion tools this machine can use, the role each fills, and whether each is installed. |
| POST | `/api/integrations/:id/install` | Install one tool with its fixed command. Refused from another origin. |
| POST | `/api/events` | Add an event. The source is always set to `ui`; the type must be `ticket.upsert` or `note` (else 400), so this door cannot send `ticket.done`, `capacity`, `restart`, `place` or `goal`; those actions have their own routes (`POST /api/tickets/:id/restart`, `PUT /api/outcomes/:id/place`, `POST /api/goals`). The key is stored as `ui:<key>` (so it cannot collide with a tracker key), and the same key twice adds it once. It answers 201 `{ added: true }` for a new event and 200 `{ added: false }` for a repeat. A missing key, a `ticket.upsert` payload with no `id` or with a field outside `id`, `title`, `body`, `repo`, `job`, `parent`, `blockers`, `rank`, `kind`, `intent` (`open`, `held`, `closed` or `cancelled`; any other value gets 400), `line` (the Done-when line of its outcome it serves: a whole number from 1, or null), and a `note` with no text or ticket get 400; a `note` for a ticket that does not exist gets 404, like `POST /api/tickets/:id/notes`. A `ticket.upsert` for an id that a source other than `ui`, `cli` or `local` owns (a tracker ticket) gets 409 (code `ticket_owned`) and writes nothing. A `ticket.upsert` with source `ui` or `cli`, no `parent` and no `job` (or a job no runbook names) is an outcome: it gets the `review` job, like a typed goal. A ticket may carry `kind`: `work` (the default) or `gate`. |

Routes that call a model or start a process (`/api/planner`, `/api/planner/stream`, `/api/integrations`, `/api/integrations/:id/install`, `/api/roles`) have a deadline and an in-flight limit. They answer `504` when the deadline passes and `429` (with `retry-after`) when four of the same class (model calls, or process routes) are already running; one class cannot take the other's slots. The work stops when the client leaves or the deadline passes. `/api/planner/stream` sends its `200` only once the answer is ready.

## Stage

Each ticket carries `stage` and `intent`. `intent` is the tracker's: `open`, `held` (a tracker state the config does
not map; never built), `closed` or `cancelled`. `stage` is derived from the intent and the engine's runs, never
copied from the tracker:

| Stage | When |
| --- | --- |
| `done` | The tracker closed it, or its last run finished done (a review that wrote more work keeps it open) and it was not reopened since. |
| `stopped` | The tracker cancelled it, or its last run failed or was cancelled (not withdrawn for other work) and it was not reopened since. |
| `running` | It has an open run that is running. |
| `waiting` | It has an open run that waits, or an open question. |
| `ready` | Open and buildable (it has a job and is not a gate), with no open run. |
| `new` | Held, or open with nothing to build. |

An Urgent ticket (`priority` 1) goes before every other ready ticket, whatever its lane, lane rank, outcome order or
own rank, and takes a free slot of its lane before any lane's minimum; a build that is not Urgent gives its slot up to
it. Its open blockers rank as Urgent too. It needs no outcome: a scoped install still reads it. A pause still stops it.

A `ticket.upsert` event may state intent by a stage name: `done` is closed, `stopped` is cancelled, any other is
open. The engine heals a stored stage that differs from the derived one when it starts. A reopen is a restart: when the tracker moves
a closed or cancelled ticket to an open state, or a restart lifts a stop, the run that ended before it no longer
makes the ticket `done` or `stopped`.

A known path with the wrong method gets `405` and an `allow` header. An unknown path gets `404`.
Errors are JSON with one shape: `{ "error": "message", "code": "not_found", "details"? }`. `code` is a machine word (`bad_request`, `unauthorized`, `forbidden`, `not_found`, `method_not_allowed`, `conflict`, `payload_too_large`, `not_implemented`, `cutover_gate`, `idempotency_conflict`, `answer_conflict`, `ticket_owned`, `no_outcome`, `no_line`, `busy`, `unavailable`, `timeout`, `bad_gateway`, `client_closed`, `internal`, `error`); `unavailable` is a `503` answer (a hook that has no secret, or a full stream); `timeout` is the `504` deadline; `bad_gateway` is the `502` answer when the planner agent fails; `client_closed` is `499`; `busy` is the `429` answer of a route that is at its limit (it sends `retry-after`); `error` is any other 4xx status with no word of its own; a failed config or lanes check is `bad_request` with the list of problems in `details`. `details` carries extra fields where a route has them. A `500` says only `internal error` and the engine logs the cause.

## Token

`serve` always runs with a token: `OF_TOKEN` when set, else one made at boot and written to the claim file (`engine.json`, readable by its owner only).
When a token is set, every `/api/` request, GET included, needs `Authorization: Bearer <token>`, else `401`. Only `GET /api/version` and `GET /api/blobs/:hash` are open (a blob's SHA-256 is its capability). The compare takes the same time for any wrong value.
A request whose `Host` is not `localhost`, `127.0.0.1` or `[::1]` gets `403`. A page may call the API from the engine's own origin or an origin in `cors`, not from any local port.
The engine adds the token to `index.html` as `<meta name="of-token">`. `EventSource` cannot send a header, so `GET /api/stream` also takes `?token=<token>`. Webhooks under `/hooks/` keep their signature and skip both checks.

## Paging

Lists take `?limit=` (1 to 1000) and `?offset=` (0 or more). The body stays a plain array;
the `x-total-count` header gives the count before paging. Without `limit`, tickets return at most 100 and runs 200.

Tickets and runs also take `?since=<change>` (or `?after=<change>`, the same). Every ticket and run carries `change`, a number from one counter that
grows on each write of a row. With `since`, a list returns only the rows changed after that number, oldest change
first, so a client that polls keeps the highest `change` it has seen and asks for what is newer. Rows written before
the counter existed carry `change: 0`.
To read a long list without skipping or repeating a row, page with the cursor: send `?after=<change>&limit=<n>`, then send the
highest `change` you read as the next `after`. Do not page with `offset` while rows change: the order shifts.

## Runs

A run's `state` is `running`, `waiting`, `interrupted`, `cancelling`, `cancelled`, `paused`, `superseded`, `done` or `failed`.
A `paused` run (no account had room) never resumes: it ends as `superseded` when a new run starts for its ticket.
A run's worktree is removed whenever the run ends; its ticket branch (`of/<ticket>` by default) stays while its pull request is open,
and the next run of the ticket pushes to the same branch, so it updates the same pull request.

A failed step's output, and the `finding` entry of a failed run, carry `kind`: `transient`, `conflict`, `checks-failed`,
`billing`, `refused` (a push the remote turned away), `silent` (an agent alive with no output for `adapters.agent.silent` seconds,
default 1200, 0 = off: its process tree is stopped as hung) or `fatal`. A `transient` error (network, a GitHub 5xx or GraphQL error, a rate limit)
does not fail a wait step: the step stays `waiting` with `{ retryAt, tries, kind, error }` and is checked again after a backoff.
`billing` is a failed check whose annotations say GitHub would not run it for the account's billing (payments failed, or the
spending limit). The run stops with no fix round. The first one in a repository asks a question on its ticket (choice
`Billing fixed`) and adds a `finding` entry keyed `alarm:billing:<repo>:<n>`; no ticket of that repository is claimed until
the question is answered.
A fix round after failed checks that leaves the pull request's head commit unchanged takes no new agent round: the engine
re-runs the failed jobs once (`gh run rerun --failed`) and adds a `finding` entry `{ rerun, before, after }` with the pull
request number and the head before and after the round. The same head failing again takes a fix round.

## Outcomes

An outcome is a head ticket that runs the `review` job. It is made the same way however it comes in: a typed goal
(`POST /api/goals`, `outcome-factory goal`), a head from the app (`POST /api/events`, see above), or a tracker parent.

Its children are `work` or `gate`. A gate is a closing ticket or a round review: it never runs and never holds the
review. The review starts once every work child is done or stopped. A ticket that waits shows `waits for 2 open child
tickets` (gates not counted); a gate shows `a gate: it closes with its outcome`.

When the review says met, the outcome is done, its gates are done, and every block the outcome (or one of its gates)
holds on a ticket outside it is released on the tracker. Each release is a `released` entry on the outcome.

The review rounds that write work have a cap (3 by default; `with.rounds` on the `outcome.apply` step). At the cap
the outcome asks its owner (a question with `cap: true`, choices `Go on` and `Stop`) instead of writing more. An
answer starts the count again.

Each Done-when line of an outcome's text is a record (`lines` on the ticket): `line` (from 1), `text` (the title: the list item), `detail` (the description: the indented rows under the item, joined with a space, or null; changing it alone keeps the state), `state`
(`open`, `met` or `not met`), `value`, `evidence` and the `run` that judged it. The text comes from the tracker; a
changed line is open again, and a tick on the tracker is not a result. The review's RESULT gives one entry per line
(`lines: [{ line, met, value, evidence }]`), written in one transaction. A `met` verdict is refused while any line is
not met. Each met line's checkbox is then ticked on the tracker once (a `ticked` entry); nothing else in the text changes.

Each ticket the review writes may give `line`: the outcome's Done-when line it serves (`tickets: [{ title, body, line, blockedBy }]`).
The engine stores it on the child (`line` on the ticket, null when none); the tracker does not keep it, so a tracker pull or
webhook never clears it. The `outcome.children` step gives the review each child's `line`.

A runbook step may carry `label`: a short line in plain present tense (`Writing the change`, `Waiting for the merge`). A ticket's
`now` and every step row (`GET /api/runs/:id`, the stream's `step` messages) carry the label from the runbook the run started
with, or null.

A run carries `epoch`, which a takeover (a claim, or a move to running from another state) adds one to; a job renews its claim only at the epoch
it started under, so a job that lost its run stops. A run that ends carries `end_reason`: `keep_open` (a review that wrote more work or asked, so
its outcome stays open) or `withdrawn` (the run was taken back for other work), or null. A step is written only while its run is open, and a done
step is final (a trigger refuses any other write).

An event whose handling fails is tried again after 5 s, 30 s, 2 min and 10 min. The fifth failure is final: the event is marked handled and is
not tried again. The engine records that once, as a `finding` entry on the event's ticket (`event <type> failed: <error>`; a failed note is
kept as a note with its text), so a dead event is visible on its ticket.

## Notes

```
POST /api/tickets/T-1/notes
{ "text": "use the blue one", "key": "optional-unique-key" }
```

Answers `201 { key, added: true }`. Send the same `key` again and nothing more is added (`200`, `added: false`).
Without a key the server makes one. The next tick reads the note as it reads a tracker comment:
an answer to an open question, a new question, or an instruction.

## Questions

A question entry's `body` is a typed record:

```
{ "text": "Which logo?", "class": "brand", "suggestion": "Round", "evidence": ["the mark is round"],
  "choices": [{ "label": "Round" }, { "label": "Square", "description": "sharp corners" }],
  "attachments": [{ "hash": "<sha-256>", "name": "logo.png", "type": "image/png" }] }
```

A question from the outbound screen also holds `screen`: the hash of the exact lines it stopped, with choices
`Approve` and `Refuse`. Before the engine pushes a branch it screens the branch's diff (protected paths, more net
removed lines than the cap, a host the base never named, a private word); before it writes a branch name, a pull
request title or body, a comment or a ticket's text it screens that text for private words. The question names
the rule and, for a private word, only the place. `Approve` lets those exact lines through, on this run and later
ones; a changed line asks again. `Refuse` ends the step as `refused` with the reason. Settings, in the config's
`screen`: `protected` (path globs, none by default), `maxDeletions` (150), `hosts` (hosts that are never new) and
`wordsFile` (a private word list, one regular expression a line, kept outside every repository; a file set but
unreadable refuses). `outcome-factory screen history <repo>` names each commit of a repository whose message,
added lines or file names hold a private word, before the repository goes public.

`class` is the owner's class of the question: `money`, `client data`, `brand`, `security`, `release` or `other` (a
config may give its own list; any other value is `other`). `suggestion` is the recommendation and `evidence` a line
or a list of lines that back it. A question without both is refused, so a bare ask never reaches the owner; older
questions may lack them. Older questions may hold choices as plain strings; read a string as its label. An attachment is a blob:
show it from `GET /api/blobs/:hash`. Pictures are never inline in `text`. The tracker comment and chat post of a
question link each attachment at `webhooks.publicUrl` when it is set, else at the engine's local address.
An agent that ends blocked names its attachments as file paths in its worktree (`"attachments": ["shot.png"]` in
its RESULT); the engine stores each as a blob. A path outside the worktree is dropped.
A new question is recorded with a `note` entry on the ticket (`{ "unposted": "tracker", "pending": true }`), in the same commit, and a `{ "posted": "tracker" }` entry when the comment lands; a question with the first and not the second (a failed post, or an engine that stopped before the post) is posted again each
tick under the key `q:<ticket>:<round>` while the question is open, so it lands once.

Answer with a choice, free text, or both:

```
POST /api/tickets/T-1/answer
{ "round": 1, "choice": "Square", "text": "with a thin border" }
```

Answers `201 { round, added: true }`; the round's answer entry has `body: { choice, text }`. A round that already
has its answer adds nothing when the request repeats the stored answer (`200`, `added: false`, with the stored `answer`); a different
choice or text answers `409` with code `answer_conflict`. `409` when the ticket has no question in that round, `400` for a
choice the question does not offer or for neither a choice nor text. A free note still goes to `/notes`.

## Stats

```json
{
  "stages": { "done": 2, "new": 1 },
  "lanes": [{ "id": "main", "used": 1, "slots": 2 }],
  "slots": { "used": 1, "total": 3 },
  "claim_to_done": {
    "last5": { "ms": [100, 90, 80, 70, 60], "avg_ms": 80 },
    "prev5": { "ms": [50, 40, 30, 20, 10], "avg_ms": 30 }
  }
}
```

`used` counts the runs that do work, the same count the planner and `/api/lanes` use: a run that only re-checks a wait holds no slot.

Claim-to-done is `ended - started` of runs that ended `done`, newest first: the last 5, then the 5 before.

## Stream

`GET /api/stream` keeps the connection open and sends one message per changed row:

```
event: ticket
data: {"id":"T-1","stage":"running",...}

event: run
data: {"id":"r1","ticket":"T-1","state":"running",...}

event: step
data: {"run":"r1","id":"build/make","state":"done","label":"Writing the change",...}

event: entry
data: {"key":"...","ticket":"T-1","kind":"stage","body":{"stage":"running"},...}

event: outcome
data: {"id":"T-1","sort_key":2,"created":...}

event: line
data: {"outcome":"T-1","line":1,"state":"met",...}

event: config
data: {"change":43}

event: board
data: {"change":42}
```

An `outcome` message carries the stored sort key as `sort_key`, not `order`: `order` on the API is the position from 0 inside the lane, and the stream does not send it. Re-read the outcome for its lane position.

Tickets, runs, steps, entries, outcomes and Done-when lines share one change counter. Each message's `id:` is its row's `change`
number (the row carries it too), and messages come oldest change first. To catch up after a gap, reconnect with the
`Last-Event-ID` header (an `EventSource` sends it by itself) or `?since=<change>`: the stream first replays every change after
that number, then goes live. Without either, it starts at the newest change. A number newer than the database sends one
`reset` event (the database changed; reload everything); so does a client more than `maxReplay` (5000) changed rows behind, so a reconnect never makes the engine read the whole database. A value that is not a whole number is a 400. The counter is stored in
the database, so it survives a restart. A row changed twice while the client was away is sent once, as it is now.

The explain, lane and order that the ticket list adds depend on other tickets, so a ticket, run, outcome or line message is
followed by a `board` signal: reload the ticket list on it. So is an `entry` message of kind `question` or `answer`, or one whose key starts with `alarm:billing:` (they set a ticket's explain and the hold of every ticket of a repository), an `alarm` message and a `lesson` message (a lesson row as `GET /api/lessons` shows it, without `history`; it sends no `board` signal: reload the lessons list). A line that a re-read removed sends no message; the `board`
signal covers it. A `step` message sends no `board` signal and no `ticket` message: a client that shows a ticket's `now`
updates it from the `step` messages of `now.run` (each carries `label`), and reads `now` again on the next ticket list.
Settings that are no row also send a message: after `POST /api/config` (pause), `PUT /api/lanes`, `POST /api/lanes/:id` or a
config reload, the stream sends `config` (its `id:` is a new number from the same counter) and then `board`. Reload
`/api/config`, `/api/lanes` and `/api/stats` on `config`. It is not replayed after a gap; a client that reconnects reloads them.
Each committed change is pushed as it happens: the engine publishes every write to tickets, runs, steps and
entries, and a write from another process (a job, the command line) reaches it through the wake file
(a file the writing process touches after each commit; the server watches it and reads the rows changed since its last change number). A write that rolled back is never sent. The server sends a `: beat` comment every 15 seconds. In a browser, `new EventSource('/api/stream')` reconnects by itself.

A client whose send buffer passes 1 MiB is closed (it reconnects with `Last-Event-ID` and gets what it missed). The server serves at most 100
stream clients at once; the next gets 503. A `: beat` comment and a read of the stored marks every 10 seconds keep a dropped
notification from stalling the stream.

## CORS

A page the engine serves may call the API from its own origin. A front end on another origin or port must be listed in the config.
To allow other origins, set `"cors": ["https://ui.example"]` in the config (`"*"` allows any).
Preflight `OPTIONS` answers `204`. The `x-total-count` header is exposed.

## Adding a route

Add one line to the `routes` table in `src/api.mjs` (`{ method, path, handler }`, with `:name` for a path part)
and the same path to `docs/openapi.json`. The test `docs/openapi.json describes exactly the routes the API serves` fails until both agree.
Raise `API_VERSION` in `src/api.mjs` and `info.version` in `docs/openapi.json` together; `GET /api/version` reports it.

The page's calls are a contract too. `tests/fixtures/app-routes.json` lists every route the page in
the app repository calls; that repository's `scripts/api-routes.mjs` writes it. The test `every route the app calls
is in docs/openapi.json` fails when the page calls a route this file does not list, unless the page marks it pending
(a route still being built). Regenerate the fixture after the page changes its calls.

## Webhooks

`POST /hooks/linear` and `POST /hooks/github` take signed webhooks (they sit outside `/api/` and need no token).
Each checks an HMAC SHA-256 of the exact body against its secret (header `linear-signature` for Linear,
`x-hub-signature-256` for GitHub). `outcome-factory webhooks register` makes both webhooks at `webhooks.publicUrl`
(config: the public address that reaches this engine) with new secrets, kept owner-only beside the database; the
environment (`OF_LINEAR_WEBHOOK_SECRET`, `OF_GITHUB_WEBHOOK_SECRET`) is used when none were registered.
With webhooks registered, the tracker pull is a slow fallback: once per `webhooks.fallbackMinutes` (default 10),
reading only what changed since the last pull. A pull request or check on a branch named `<branchPrefix><ticket>`
is matched to that ticket.
A failed tracker pull backs off: the next pull waits `pullBackoffSeconds` (default 30) times 2 per failure in a row, at most `pullBackoffMaxMinutes` (default 15); a good pull resets it. The pull cadence is `pullEverySeconds` (default 30, minimum 1).
A hook with no secret set answers `503`; a bad signature, or a Linear `webhookTimestamp` more than 60 seconds off, answers `401`.

| From | Becomes | Key |
| --- | --- | --- |
| Linear issue created or updated | `ticket.upsert` | `linear:<identifier>:<updatedAt>` |
| Linear comment created | `note` | `linear:comment:<id>` |
| GitHub pull request merged | `pr.merged` | `github:<repo>#<number>:merged` |
| GitHub check run completed | `check.finished` | `github:<repo>:check:<id>:<conclusion>` |

Anything else answers `202 { ignored: true }`. A taken event answers `200 { added, key }`; the same change sent twice adds it once.
The keys match the Linear pull, which reads only what changed since its cursor, so a missed webhook is caught on the next pull. A comment the engine wrote itself is never a note.
A new event wakes the controller at once instead of at the next interval.
The server listens on 127.0.0.1, so a webhook reaches it through a tunnel or a reverse proxy.
