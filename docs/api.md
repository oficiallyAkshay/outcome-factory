# The API

`outcome-factory serve` starts the API on `http://127.0.0.1:<port>` (port from the config, 7420 by default).
The full contract is in [openapi.json](openapi.json) (OpenAPI 3.1). A test checks that it lists exactly the routes the server has. This page holds what the contract does not say.

## Deadlines

Routes that call a model or start a process (`/api/planner`, `/api/planner/stream`, `/api/outcomes/:id/chat`, `/api/integrations`, `/api/integrations/:id/install`, `/api/roles`) have a deadline and an in-flight limit. They answer `504` when the deadline passes and `429` (with `retry-after`) when four of the same class (model calls, or process routes) are already running; one class cannot take the other's slots. The work stops when the client leaves or the deadline passes. `/api/planner/stream` and `/api/outcomes/:id/chat` send their `200` only once the answer is ready.

## Stage

Each ticket carries `stage` and `intent`. `intent` is the tracker's: `open`, `held` (a tracker state the config does
not map; never built), `closed` or `cancelled`. `stage` is derived from the intent and the engine's runs, never
copied from the tracker:

| Stage | When |
| --- | --- |
| `done` | The tracker closed it, or its last run finished done (a review that wrote more work keeps it open) and it was not reopened since. |
| `stopped` | The tracker cancelled it, or its last run failed, and it was not reopened since. A run cancelled by a person or with no cause is no stop: it ends withdrawn and parks the ticket (intent `held`, Backlog in the tracker, one comment). |

Each `stopped` stage entry records its cause in `cause`: `person` (a person's cancel: a Drop it or Drop them answer, with `by` naming the answer, or a move to Canceled in the tracker), a listed close (`duplicate`, `superseded` or `nothing left`, with the `text` its comment says) or `failed` (a run failed). Only the first two write Canceled. A ticket stopped because a run failed keeps its tracker status and gets one comment with the step and the error, recorded in an entry of kind `stopcomment` with its kind; the kind is `fatal` only when a fatal finding exists. Every status write, whatever its adapter, is one entry of kind `status` (`status`, `cause`, `by`, `commented`) stored before the tracker call; a Canceled with no allowed cause is not sent and raises one alarm (`canceled-refused:<ticket>:<cause>`). A ticket the tracker already reads as Canceled or Duplicate gets no status write and no comment. `outcome-factory stops --canceled` counts the writes and stops that break this rule (docs/reference/stops.md).
| `running` | It has an open run that is running. |
| `waiting` | It has an open run that waits, or an open question. |
| `ready` | Open and buildable (it has a job and is not a gate), with no open run. |
| `new` | Held, or open with nothing to build. |

An Urgent ticket (`priority` 1) goes before every other ready ticket, whatever its lane, the lane's place in the order, outcome order or
own rank, and takes a free slot of its lane before any lane's minimum; a build that is not Urgent gives its slot up to
it. Its open blockers rank as Urgent too. It needs no outcome: a scoped install still reads it. A pause still stops it.

A `ticket.upsert` event may state intent by a stage name: `done` is closed, `stopped` is cancelled, any other is
open.

With a tracker other than the local board connected, the board holds only that tracker's tickets. `POST /api/events`
refuses a `ticket.upsert` for a new ticket with `409` (`not_in_tracker`), stores nothing, and names `POST /api/filing`,
the door that files work in the tracker. `POST /api/goals` files the outcome in the tracker first and answers with the
tracker's id; when the tracker cannot be reached it answers `502` with the reason and stores nothing, and the same key
sent again later files the goal once. A goal's `stream` names the work stream it is filed in. With the local board alone, both work as before. A reopen is a restart: when the tracker moves
a closed or cancelled ticket to an open state, or a restart lifts a stop, the run that ended before it no longer
makes the ticket `done` or `stopped`.
On a done ticket, `POST /api/tickets/:id/restart` with a `note` saying what is missing files one new linked ticket that carries the note, and the done ticket stays done (409 without a note). A done outcome opens again instead and reads the note.

A known path with the wrong method gets `405` and an `allow` header. An unknown path gets `404`.
Errors are JSON with one shape: `{ "error": "message", "code": "not_found", "details"? }`. `code` is a machine word (`bad_request`, `unauthorized`, `forbidden`, `not_found`, `method_not_allowed`, `conflict`, `payload_too_large`, `not_implemented`, `answer_conflict`, `ticket_owned`, `not_in_tracker`, `no_outcome`, `no_line`, `no_blocker`, `not_outcome`, `cycle`, `crossing`, `layout_refused`, `lane_order_refused`, `save_refused`, `busy`, `unavailable`, `timeout`, `bad_gateway`, `client_closed`, `internal`, `error`); `unavailable` is a `503` answer (a hook that has no secret); `save_refused` is the `503` answer of a save that found the database's write lock held for 700 ms (the old value is kept: send it again); `timeout` is the `504` deadline; `bad_gateway` is the `502` answer when the planner agent fails; `client_closed` is `499`; `busy` is the `429` answer of a route that is at its limit (it sends `retry-after`); `error` is any other 4xx status with no word of its own; a failed config or lanes check is `bad_request` with the list of problems in `details`. A JSON body is checked against its operation's `requestBody` schema in `openapi.json` before the handler runs: a body the spec refuses is `bad_request` with each fault in `details`. `details` carries extra fields where a route has them. A `500` says only `internal error` and the engine logs the cause.

## Token

`serve` always runs with a token: `OF_TOKEN` when set, else one made at boot and written to `owner.token` in the engine home (readable by its owner only). The claim file (`engine.json`) holds only a file token derived from it: it opens every route except the owner-only ones (answers, notes, file reads, npm setup, chat filing), which answer `401` to it. The owner's app and `outcome-factory` send the owner credential (`OF_TOKEN`, else `owner.token`).
When a token is set, every `/api/` request, GET included, needs `Authorization: Bearer <token>`, else `401`. Only `GET /api/version` and `GET /api/blobs/:hash` are open (a blob's SHA-256 is its capability). The compare takes the same time for any wrong value.
A request whose `Host` is not `localhost`, `127.0.0.1` or `[::1]`, or that carries a proxy header (`Forwarded`, `Via`, `X-Real-IP`, `X-Forwarded-*`, `Tailscale-*`), came through a proxy and gets `403` unless it names a login in `proxy.logins` (see Private network proxy). A bare request for `GET /api/blobs/:hash` with a foreign `Host` and no proxy header stays open. A page may call the API from the engine's own origin or an origin in `cors`, not from any local port.
The engine never writes the token into a served page: `GET /` returns `index.html` as it is, so a local account that reads the page learns no token. The app is given the token another way. `EventSource` cannot send a header, so `GET /api/stream` also takes `?token=<token>`. Webhooks under `/hooks/` keep their signature and skip both checks.

## Private network proxy

A private-network proxy such as Tailscale Serve may forward to the engine. Set `"proxy": { "logins": ["person@corp"], "origin": "https://engine.example.net" }` in the config (a boot key). A request through a proxy needs a `Tailscale-User-Login` header that names one of `logins` (compared without case), the login the private network vouches for: Tailscale Serve sets that header itself and strips the client's own copy. Any other proxied request gets `403`, on the page (so no token is shown) and on every `/api/` path. An empty or missing list allows nobody. A request that carries `Tailscale-Funnel-Request`, the mark of a public request through Tailscale Funnel (which sets no login header), is always refused, whoever it names. An allowed request must name the `origin` host (or a local one) as its `Host`. The `origin` is also the one https origin a page may write from: a write from any other origin gets `403`. Requests from this machine, with no proxy header, work as before. `/hooks/` keep their signature.

## Phone address

`GET /api/phone` answers `{ open, address, port, logins, public, publicPorts, say }`: whether the Tailscale Serve address is open, who is allowed, and whether Funnel reaches the engine. `POST /api/phone/on` (optional `{ "port": 8443 }`) opens it on a port of its own, writes `proxy.origin`, `proxy.logins` and `proxy.phone`, and answers `{ address, port, login, restart: true }`; `POST /api/phone/off` removes only what that made and answers `{ closed, say }`. A step that is missing, a port that Funnel has open and a port that holds another entry answer `409` with the reason. A build session gets `403`. See [phone](reference/phone.md).

## Phone alerts

`GET /api/push` answers `{ key, subscriptions }`: the engine's public push key (made on this machine at first use; the private key never leaves it) and how many phones are saved. `POST /api/push/subscriptions` saves one phone with `{ endpoint, keys: { p256dh, auth } }` as the browser's `PushSubscription` gives it, and `DELETE /api/push/subscriptions` with `{ endpoint }` removes it; a malformed subscription, or an endpoint that is not an https address of a push service, answers `400`. `POST /api/push/test` sends one test alert to each saved phone and answers `{ sent, gone, failed }`. Through the phone address these routes are open only to the logins in `proxy.logins`: any other login gets `403`. The engine sends one alert when a new question waits for you (several that arrive together are one alert), when the factory has no work left for 5 minutes, and when it stops. It sends one alert of kind `alarm` for each cause of class `owner` (an alarm only you can clear, such as `engine:claude-login`, `capacity`, `budget` or `billing:<repo>`): `2 things need you`; causes raised within 10 seconds share one alert, and a paused engine still sends it. A cause is told once, not again after a restart, and again only after it has been clear for 24 hours; a send no phone accepts is tried again every 5 minutes. The question of the Actions budget and of the code host billing is the alert of its cause: no second one is sent. `GET /api/stats` lists every `owner` alarm in `alarms`, each with `todo`, what you do to clear it. An answered question sends none. An alert holds only its kind, a count and the page to open, such as `2 questions wait`: it passes through the phone maker's push service, so it never holds a ticket title, question text or name. A subscription the push service reports gone is removed, and a failed send never holds up a run. See [phone](reference/phone.md#alerts).

## Paging

Lists take `?limit=` (1 to 1000) and `?offset=` (0 or more). The body stays a plain array;
the `x-total-count` header gives the count before paging. Without `limit`, tickets return at most 100 and runs 200.
`GET /api/tickets?all=1` gives the whole list in one response, from one list at one change number, whatever `limit` says. A read made of pages is torn by a board that moves between two requests; the front process compares its held board with this read.

`GET /api/tickets?closed=short` gives each closed ticket (stage `done` or `stopped`) that sits under another and has none under it as a short row: `id`, `title`, `stage`, `intent`,
`parent`, `line`, `created`, `opened`, `updated`, `blockers` (the ids it waited on) and `short: true`. Every ticket stays in the list at the same place, so the count,
the order and the pages do not change, and a reader still finds each blocker and counts each closed ticket. A short row has no text,
lines, labels or reasons: `GET /api/tickets/:id` gives the whole ticket when it is opened. A closed ticket that a run works
on now (its `now` is set) keeps its whole row, and so does a closed ticket that is a card of its own (it has tickets under it, or it is under none):
the window draws it from its Done-when lines. Use it for the first read of a large board: the text and lines of closed tickets are
most of the list's bytes. Without `closed`, the list is the same as before; a value other than `short` answers `400`.

The engine keeps the built list and gives every page from it. A write the list shows (a ticket, a line, a run, a question, an answer, a
person's note, a check-in) builds it again at the next read. A note, a status or a proof the engine writes on a ticket changes no row, so
the list stays. A field that only the clock or a stored engine mark moves (the time of a next check, the place of a run) can be up to
30 seconds old.

## Runs

A run's `state` is `running`, `waiting`, `interrupted`, `cancelling`, `cancelled`, `superseded`, `done` or `failed`.
A run carries `slot` and `machine`. `slot` is the slot the run holds now: `local`, `remote`, `burst:<cell>`, or empty (a run on this machine has no place); a run that went on into work and has no job yet adds `+goes`. `machine` is the machine of its last try: `engine Mac`, `other Mac` or `cell:<id>`, never a slot kind such as `railway`. The rows `place:<run>` and `cell:goes:<run>` of the intake table no longer exist: the first start with this version copies the rows of live runs into `slot` and deletes every such row. The rows `here:`, `heremeta:`, `heretry:`, `versions:`, `nocell:`, `stayswhy:`, `boundhere:`, `need:`, `needlog:`, `no-ability:`, `noability-asked:` and a slot value `here` are deleted at start in the same way; nothing reads them. The one record of placement is `failedat:<run>`, the places a run failed on, which dies with the run ([where a run may go](reference/lanes.md#where-a-run-may-go)).
A try is one send of one agent step to one machine, kept in the `tries` table: the run, the step, the number of the try, the ticket, the machine, the hash of the machine's sheet, the needs of the run (JSON, from `needsOf`), a hash of the ticket text and its answers, the start and the end, `ended` and `why`. `ended` is `done`, `failed`, `lacked`, `cancelled` or `restart`. `lacked` means the step could not finish because of something that machine does not have, and it carries `reach`: `ticket` (the ticket's later runs also lack it: a blocked answer that says it needs the engine, a refusal of the job by the job runner, a job stopped at the longest time the machine allows, an archived repository) or `run` (this run only: rule files that cannot be built or sent, a push refused because the job rewrote the branch, no answer from the machine after the set number of tries). An account or usage limit, a cancel, an engine restart, heat, a single network drop, a cell that went down and a Railway call limit are never `lacked`. A step sent again after a result fault is the same try. An engine start closes every open try `restart`. A try records what happened and holds no verdict about where a ticket may run. `outcome-factory slots check --unnamed` prints one number, 0 when each step sent in the last 24 hours has a try that names its machine and sheet ([slots](reference/slots.md)).
A run that ended `cancelled` stores its cause in `withdrawn_by`: `heat`, `order`, `pause`, `restart`, `person`, `ended`, `renumbered`, `sign`, `blocker`, `outcome`, `waits`, `moved`, `fix`, `parked`, `settled`, or a hold code (`stage`, `tracker`, `intent`, `gate`, `tworepos`, `unknownrepo`, `nojob`, `norepo`, `unfiled`, `kids`, `billing`, `question`, `fixes`, `watch`). There is no `other`: a cancel that names none stores none, and `outcome-factory stops --no-cause` counts it. `person` always has an entry of kind `person` with the key `person:<run id>`.

`POST /api/runs/:id/cancel` takes an optional body `{ "cause": "pause" | "restart" | "order" | "heat" }`. With a cause the run ends withdrawn under it and its ticket is ready again, with no stop. Without one, a caller that is not a build session cancels as a person: the cause `person` is stored with its action entry, and the ticket stops as before. Any other `cause` answers `400`, and so does a build session that gives none. A second cancel of one run is the same `200` and keeps the first cause; a run that already ended `done` or `failed` answers `409`.
A run's worktree is removed whenever the run ends; its ticket branch (`of/<ticket>` by default) stays while its pull request is open,
and the next run of the ticket pushes to the same branch, so it updates the same pull request.

A step that fails does not end its run, and only a failure in one of the owner's classes (money, client data, brand, security, accounts, deletion, release, owner) is asked: the step waits on a question, `Try again` or `Drop it` (`{ failure, asked }`, or `{ failure, joins: { ticket, round } }` when the same error already asks on another ticket of the same repository), and the question carries the class the step stored. `Try again` runs the step again with his note; only `Drop it` fails the run and stops the ticket. An agent RESULT of `failed` carries `result` (why), `tried` and `suggestion`. Any other failure, an agent `failed` included, is stored as an entry (`stepfail:<ticket>:<step>:<n>`, with what handled it in `stephandled:<ticket>:<step>:<n>`) and runs again `limits.unknownTries` times (default 3; 0 is no retry), each after a longer wait, with one instruction entry before each try (the try, the last reason, what was tried, what the agent suggested). The tries are counted for the ticket and the step since the step last passed, so a new run, a pause or a restart does not reset them. After the last, one fix ticket is filed (kind `unfinished` for an agent `failed`, titled "Unblock <ticket>: its step could not finish") and the ticket waits on it. With no fix to file, a ticket that is itself a fix, or a fix already filed for the step, nothing is asked and no second fix is filed: the step runs again after a wait that doubles (up to a day), and one alarm `engine:stuck:<ticket>:<step>` names the ticket, step and cause until the step passes or the ticket is Canceled or Done. After seven days of such retries with no pass the ticket moves to Backlog with a note, and runs nothing until a person moves it out. A fix ticket that is done, cancelled or failed holds nothing: the blocker comes off and the step runs again. A merged fault fix in this repository is the exception while it is held for its version: it holds the tickets it blocks until the running engine has it. A landing step (`build/landed`) whose fix ticket closed while its pull request still has a failed check that is not red on main goes back to its agent with the failing log: up to three rounds, counted apart from the first fix rounds, the wait between them doubling from 30 minutes. A step the owner refused with Stop on the outbound screen is not retried.

A failed step's output, and the `finding` entry of a failed run, carry `kind`: `transient`, `conflict`, `checks-failed`,
`billing`, `refused` (a push the remote turned away), `silent` (an agent alive with no output for `adapters.agent.silent` seconds,
default 1200, 0 = off: its process tree is stopped as hung) or `fatal`. A `transient` error (network, a GitHub 5xx or GraphQL error, a rate limit)
does not fail a wait step: the step stays `waiting` with `{ retryAt, tries, kind, error }` and is checked again after a backoff.
`billing` is a failed check whose annotations say GitHub would not run it for the account's billing (payments failed, or the
spending limit). The run stops with no fix round. The first one in a repository asks a question on its ticket (choice
`Billing fixed`) and adds a `finding` entry keyed `billing:<repo>:<n>`; no ticket of that repository is claimed until
the question is answered.
The agent that wrote a change lands it: it pushes, opens the pull request, fixes red checks and conflicts, and merges.
The engine then checks that the work is on main. When it is not, the work goes back to the agent with the state: red checks,
a conflict, a pull request that is open, closed or missing. A round for checks that only still run is not counted.
A fix round after failed checks carries the failing log: the last lines of each failed job (`gh run view --log-failed`, at
most 3 runs and 6000 characters). Checks that still fail once the step's fix rounds (`maxRedo`) are used up are diagnosed
as an engine cause (`checks-failed`): one fix ticket is filed under the outcome of the ticket that broke (`filing.alarms.under` only when the ticket has no open outcome) and the ticket waits on it, with no question.
A failed check whose newest run on the base branch's head failed too is red on main, not the branch's fault: the engine does not count it
against the pull request. A check still running on main, or one with no run there, counts as usual.

## Outcomes

An outcome is a head ticket that runs the `review` job. It is made the same way however it comes in: a typed goal
(`POST /api/goals`, `outcome-factory goal`), a head from the app (`POST /api/events`, see above), or a tracker parent.

Its children are `work` or `gate`. A gate is a closing ticket or a round review: it never runs and never holds the
review. The review starts once every work child is done or stopped. A ticket that waits shows `waits for 2 open child
tickets` (gates not counted); a gate shows `a gate: it closes with its outcome`. No review judges one line while other
work is open.
A line with a proof is read by its proof check, never judged by a review. While it is open, its proof check files the fix when it keeps missing. Ten minutes after the last of its tickets closed, a gaps
look runs if it is not met. That look takes in every such line of the outcome: they are in `gaps` of the review's `lines` item,
each with its `why` (`red`, `missing`, `no number` or `short`), `due` (whether this look is for it), `look` (its number) and
`expected` (when the last look said the number was due). While other work is open the item also has `gapsOnly: true`: the look
then judges no line. The review looks for a structural block, something that keeps a line from ever being met, and files what removes it. For a
line with no number it may give `gapNext: [{ line, next, why }]`, where `next` is the minutes until the run that gives the number is
due and `why` is one short plain sentence for the owner (no ticket ids, pull request numbers or UTC times); the engine keeps it with the time and sends it as `nextLookWhy`. The engine looks again 10 minutes after that run if there is still no number, at most 3 looks for the same finished tickets.
A part a build handed over with the state `live` is in the `missing` list of its ticket, and starts no review by itself. A review that has standing work on a clock (a series
that files its next round) gives that line `look`, the minutes to its next look: the engine starts the review again then,
at most 24 hours after each look, until a look gives `"look": 0`.
Once no work child is open, the whole review runs: it judges every line again (it may reopen a ticked line), the tickets
tied to no line, and whether the lines together meet the goal. Only the whole review closes the outcome, and only when every line is met.

A line with no proof, from before every line had one, is held while it is open and not removed or settled: no ticket that serves it
starts, and no review of its outcome starts. Its tickets and its outcome show `needs refiling: line 2 has no proof` (code `refile`),
and the line view of `GET /api/tickets/:id` gives that text as `held`. The hold ends by itself once the line gets a proof.

When the review says met, the outcome is done, its gates are done, and every block the outcome (or one of its gates)
holds on a ticket outside it is released on the tracker. Each release is a `released` entry on the outcome.

The review rounds that write work have a cap (3 by default; `with.rounds` on the `outcome.apply` step), counted apart:
a gaps look counts, per Done-when line, the gaps looks that wrote work for that line; the whole review counts only
whole reviews. At the cap
the outcome asks its owner (a question with `cap: true`, choices `Go on` and `Stop`) instead of writing more. An
answer starts the count again.

Each Done-when line of an outcome's text is a record (`lines` on the ticket): `line` (from 1), `text` (the title: the list item), `detail` (the description: the indented rows under the item, joined with a space, or null; changing it alone keeps the state), `state`
(`open`, `met` or `not met`), `value`, `evidence` and the `run` that judged it. The text comes from the tracker; a
changed line is open again, and a tick on the tracker is not a result. The review's RESULT gives one entry per line
(`lines: [{ line, met, value, evidence }]`), written in one transaction. A `met` verdict is refused while any line is
not met. Each met line's checkbox is then ticked on the tracker once (a `ticked` entry); nothing else in the text changes.

A line may end `waived` or `dropped` in place of a check: `lines: [{ line, result: "waived", answer: { ticket, round } }]`. The answer must be one the owner gave on the outcome or on a ticket under it; one that does not exist, or that the engine decided for him, sends the review back. The line is stored met, so the outcome can close, with `settled: { kind, ticket, round }`; the done report and every reader show it as waived or dropped, never met. The review reads the owner's answers in the `answers` of its `lines` item.

A whole review (never a gaps look) also gives two completion audit fields (template/index/review.md, "Completion audit"):
- `audit`: `{ reviewers: [text], checks: [{ group, lines: [line numbers], did, result }] }`, the evidence of the audit it ran.
  `group` is one of `works`, `trusted`, `finished`, `lean` and `holds`; a check counts when `did` and `result` are both set. On an
  outcome with a merged pull request anywhere under it, a `met` verdict is refused (and sent back once) unless each group has a
  check and every line is in the `lines` of a `works` check. The engine keeps an accepted audit as a note (`audit:<run>`) and sends the
  last one to the next whole review as `audit` in its `lines` item. An audit whose `met` is refused is not kept.
- `newLines`: `["<title>\n<detail>"]`, Done-when lines the audit adds for a finding that fits no line; read only with the verdict
  `more`. Each is numbered after the last line, a line whose title the outcome already has is not added again, and each new line
  needs a ticket in `tickets` that gives its number, else the answer is sent back. The lines are added to the outcome's text (in the
  tracker and the engine) when their tickets are filed, and those tickets count as the filing of their line.

A line judged not met that no ticket serves carries `waits`, why it waits: a list of the other line numbers it waits on (`[1]`), or
`"owner"` for a pick or an answer of the owner. Every other line has `waits: null`, and so does a record written before the field.
The review gives it per line (`lines: [{ line, result, waits }]`); a ticket the engine leaves out because it waits on an open owner
pick gives its line `"owner"`. A line not met with no ticket and no `waits` is a filing fault: the review is sent back once, and on
the second miss the engine files that line's ticket. `GET /api/tickets` and the event stream send `waits` with each line.

A line carries `proof`, its typed proof (src/proof-typed.mjs, below), written by the one proof writer (src/proof-write.mjs) and never
read from the line's text, or null with none; a read of the text keeps it. A line whose indented rows hold an `After:` row (src/after.mjs)
carries `after` (the keys of the lines it follows, or `{ reason }`), null with no row. The proof check (src/proof-read.mjs, the job
`proof-check`) is the only reader of a proof: one run for each outcome with due proofs, in its work stream, gives one check-in for each
due proof, `{ value, made }` or `{ unread: true, reason }`; each is kept as one `sample` entry on the outcome, dated by `made` (the time
the proof was made), and a check-in given again is kept once. A paused work stream stores `{ skipped: "stream paused" }`.
After each check and on each engine tick, a proof line carries `mark` (src/proof-watch.mjs): `{ state, reason, since, from, lock? }`,
its state (`locked`, `waiting` or `met`, from `proofState`), when counting began, and the check-in its count restarted after.
A line already met is never checked again. Neither the mark nor the tick files a ticket or asks the owner: a proof the count leaves red
(a check-in that misses after the one before it met the target, a Clock proof that missed 3 check-ins in a row with no fix open, or an unread check-in of this check) gets the proof check's why
step (src/proof-why.mjs), in the same session, on the work stream's build model (`models.build`, else `model`, else Claude's default:
the CLI names it, so the resumed session does not keep the read step's small model). It answers `why: [{ line, pick, reason, ticket?,
proof? }]`, one pick for each red proof: `not-yet` files nothing and always gives `wait`: `for`, what it waits for, and `minutes`, until that is due; the engine reads the proof once at that time whatever its trigger, and a reading of the same value starts no new session before then and does after it; `work` files one build ticket under the line (`ticket`: its title and
body), which locks the proof until it is done, and the proof is checked again at once then; `unread` stores an unread check-in with the
reason and files a ticket only when the same reason comes on the next why; `wrong` saves the corrected typed proof (`proof`) through
the edit route's writer, by `proof-check`, and a looser one is one question to the owner ("Loosen it" saves it as his edit). The
session never writes a fix itself. At most one open ticket filed by a proof is under a line at a time: a second red while it is open
files nothing. A work pick is also compared with every open build ticket of the whole outcome (each red proof lists them in
`outcomeOpen`): one that already covers the cause (the pick names it in `covered`, by its id or by the line of another pick of the
answer, or its title is a near-copy) takes the line, and nothing new is filed. A why answer the engine cannot read goes back to the session twice; then each red proof waits for its next trigger.
Code reads every typed proof; the proof check's session reads only judged-text proofs, on the cheapest model (`models.check`, else Claude's small model; a judged-text source uses `models.judge`, else
the configured model), is told each proof's source, where it is read and the method of its last good check-in, and changes nothing.
An open owner question holds only the proofs of the lines it names (`watch`). An answer the engine cannot read goes back to the same
session with the reason, twice; then each proof gets an unread check-in with that reason, and the owner is never asked. A met proof
closes its line (state met, the tracker's tick) and emits "proof met". When a ticket under a line closes, the line's proof is read once
more (the wake), on top of its own clock. A read where the data has not landed yet is pending: it files nothing and resets no count. A
`work` fix for a red proof after a merge names the last merged ticket under the line and its pull request.

The After rows of an outcome are checked as a set when its text is read: a row that closes a cycle (`a` after `b` after `a`, a line
after itself) is stored as `after: { reason }` on each line it holds, such as
`the After rows make a cycle: a after b after a`. `GET /api/outcomes/:id/lines` gives the tree of lines: `[{ line, key, text, parents,
children, reason? }]`, with `parents` the numbers of the lines its After row names and `children` the lines that name it; a refused row gives no
parents and its `reason`. 404 when the outcome is unknown. After rows order the lines and the app's graph draws them; a line with a
proof waits for another line's proof by its `proof-met` trigger, never by an After row.
Three writers put After rows on an outcome's lines, each in the words of `AFTER_FORM` (src/after.mjs). The planner (`POST /api/planner`
and the intake) ends a line another line needs with ` [key]` and writes `After: <key>` on its own row in the dependent line's string.
The filing review does the same on a new head's lines; `planErrors` refuses a row that names a key none of the head's lines has (its own
`[key]`, or the one the engine stamps from its first words), its own line, or a ring. The outcome review's `lines` item carries each line's
`key` and `after`; the review gives `afterRow` (the keys) on a line with no After row, the engine writes `After: <keys>` under that line,
and a row that names an unknown key, its own line or a ring sends the review back once with the reason. An `afterRow` on a line that
already has an After row is left out.
A review never judges a line that has a proof: its entry for such a line is dropped, and the line's row is the engine's (met when its
proof is met, else wait). A review's answer has no `readings`. A look that finds a line with no proof that merged code alone cannot
prove gives that line `addProof`, a typed proof (src/proof-typed.mjs); the engine writes it on the line through its one proof writer
(src/proof-write.mjs), never into the outcome's text, and a refused one sends the review back once with its fault. The planner
(`POST /api/planner`, its `proofs`), a goal (`POST /api/goals`, `proofs`), the ticket door (`POST /api/filing`, `outcome.proofs`) and
a filing plan (`proofs` on a head) write through the same writer, and each refuses a proof with a missing field, a source whose fields
are not filled, a `readOn` machine that is not `engine Mac` and not in `filing.machines`, or a window with no reason, naming the fault.

The planner (`reasons`), a goal (`reasons`) and the ticket door (`outcome.reasons`, `{ line, reason }`, a sentence of at most 200 characters) also take, for a line that has no proof, a short reason why merged code alone shows it. A new outcome's line with neither a proof nor a reason is refused, and the fault names the line and both ways to fix it. The door's receipt lists each line filed with a reason (`receipt.reasons`).

`GET /api/tickets/:id` gives each line its proof in one shape (`LineProof` in docs/openapi.json): `proof` (the typed proof, or null),
`typedProof` (the view below, or null with no proof), `nextCheck` (ms: the time of the proof's next check, `typedProof.next.at`; a
line with no proof gives the next look of a line at wait; null for a met or locked line, an event proof, which is checked when its
event comes, and a line with no look due),
`parents` (the numbers of the lines its After row names; `[]` for none), `locked` and `waitsFor`. A line with no proof gives the same
fields, empty. API 0.10.0 took off `samples` and `proofState`: the check-ins and the state are in `typedProof`.
Each line of an outcome also carries `reason`, why nothing of it runs (src/filing-check.mjs), or null: `{ code: "not-filed", text }`
when no session ticket serves the line, `{ code: "watching", text }` for a watched line (its proof has a source, and every other
line is met or the proof has `watchOnly: true`: it needs no session ticket, holds neither the outcome's look nor its review, and its
`text` reads "Watching: <its measure, else its source>, next look <time>"), or `{ code: "stream-off", stream, text }` when the outcome's work stream is off (every line
then carries it), or every open ticket of the line sits in a work stream that is off; `stream` is that work stream's id. An outcome
that fails the filing check also carries `filing`: `{ text: "Not fully filed", lines }`, `lines` being the numbers of the lines at
fault; null when it passes. A ticket that is not an outcome has neither field.
`GET /api/tickets` gives each line with a proof what its card draws: `typedProof` (its state and reason, its lock with the ticket
count, its newest 7 check-ins with their reasons, and `next`) and `nextCheck`, the same as `GET /api/tickets/:id` gives; it reads the
check-ins and the scheduler's records of the whole list at once, so its store reads do not grow with the count of proof lines. The
engine works an outcome's lines out again when something they were made from moves, and every 40 seconds at the latest. It keeps a
check-in's `items` and `itemsCut` only on the newest check-in that has them; `GET /api/tickets/:id` sends them on every check-in. A line
with no proof keeps the plain line record. The list has no `parents`, `locked`, `waitsFor` or `reason` (the lock is in `typedProof`).
`typedProof.next` is the line's next check by the proof scheduler's own rule (src/proof-schedule.mjs `nextCheckOf`), the one both routes
use: null for a met or locked proof, else `{ kind, at, event?, line? }`. `kind` is `running` (its outcome's check holds the line now;
`at` is when it was taken), `due` (due now and waiting for its outcome's check; `at` is the clock time it fell due, else now), `clock`
(`at` is the next clock time, counted from the unlock and the last check, so every read gives the same time: a proof on every 60
minutes checked 20 minutes ago is next checked in 40 minutes), `daily` (an event that cannot come again: `at` is a day after the last
check) or `event` (`at` null; `event` is the event it waits for, and `line` the line a `proof-met` event names). A `running` next
check also has `phase`: `queued` (no run has started), `held` (the engine could not start it; `holds` says on what) or `running`
(`started`: when its run began, ms).
Each ticket in the list also carries `heldBy`: `[{ id, lane, by }]`, the tickets that hold it with the work stream each sits in, so
a graph draws a holder from another stream as a node and the hold as an edge (`by`: `blocker` for an open blocker, `question` for the
ticket whose question a waiting run of it joined). Its `explain` is built from the engine's own fields: a held start names the pause
reason (`guard` in `GET /api/stats`, which also names a run that waits out a fault), a place in line counts the slots under the heat
cap, a waiting ticket names what its run waits for, and a running ticket that the other machine could not run says why it runs
on this machine (`running now on this machine: <reason>`).

A ticket whose reason waits for other tickets also carries `blockedBy`: `[id]`, those of them that are not done, so a page says it
is blocked, and by which, without reading the words of `explain`. It covers open blockers (its own, its outcomes', and a link read
as an outcome link), a blocker cycle, a start held because what its last run waited for is still open, and a waiting run that waits
for a ticket or for another ticket's question. A ticket that is done, cancelled or not on the board is never named, and the field
is left out when none is left. It changes nothing about when a ticket starts. It is new in API 0.19.0.

A ticket whose proof check or review waits for a slot of this machine or of its work stream carries `hereLine`: `{ job: 'proof-check' | 'review', place }`.
`place` counts the waiting checks and reviews of the same work stream, from 1, in the order the engine starts them: runs that go on
first, then the reviews in the order of the start plan, then the proof checks, oldest first. A ticket that waits with both gives its
review. The field is left out when nothing of the ticket waits. The engine writes the line in each tick, so a wait shows within one
tick, also after a restart. It changes nothing about when a check or review starts. It is new in API 0.20.0.

An open outcome carries `nextReview`: `{ at, why }`, when its outcome review looks next because of the clock, or `null` when no time is set.
`at` is a time in ms, and a time that is past is due. `why` is `watch` (a line at wait has its next look) or `finished` (the
tickets of a proof line are closed and it is not met: the look comes 10 minutes after the last close). It is `null` while other tickets block the outcome, its work stream is off, or it is held (a stop sign, your open question). It changes
nothing about when a review starts. It is new in API 0.23.0.

Each line of an open outcome carries `nextLook`: the time in ms of the next look of its outcome review at that line, or `null`. A line whose
tickets are all closed and that is not met has a time, never earlier than 10 minutes after its own last ticket closed; `nextReview.at` is the
earliest of them when the look is for finished lines. A line that is met, has an open ticket, or has no look planned has `null`, and so has
every line while the outcome is held (the cases where `nextReview` is `null`). It is new in API 0.24.0.

Beside `nextLook`, each such line carries `nextLookWhy`: why that later look waits, as one short plain sentence the outcome review wrote with `gapNext` (`why`), for example that a 4-hourly report brings the number. It is `null` when `nextLook` is `null`, and for a look that has no reason, such as the first look 10 minutes after the last close. It is new in API 0.25.0.

Each check of `GET /api/tickets/:id/ci` carries `started` and `completed`: GitHub's start and end of that check as ISO 8601 text, or `null` when GitHub gives none. It is new in API 0.21.0.

A clock time inside a text the engine writes for a person (`explain`, `reason`, a question, an alarm, a note) is in the time zone of the engine's machine (`TZ` when set), in 12-hour style: `12:14 PM`, with the day when it is not today or the text stands for a date: `12:14 PM on 29 Dec`. Time fields are unchanged: they stay ms since the epoch or ISO 8601. A wait that ended because its thing is gone says so in `explain`, such as `pull request merged, waiting for the engine to finish it`.

A ticket whose run waits for a turn to open a pull request also carries `wait`, beside the words of `explain` (`GET /api/tickets/:id/why` gives it too, only while the ticket waits for a turn): `{ turn: true, service: "github", kind: "pr.new", since, until, ms, problem, cause }`. `since` and `until` are times in ms (when the wait began and when the next try is), `ms` is their difference. A wait over 30 minutes has `problem: true` and a `cause`: `queue` (the engine's own pace of new pull requests) or `refusal` (GitHub's limit); under that, `problem` is `false` and `cause` is `null`. A wait for a turn is a wait: it is never a fault, a stop or blocked work. `wait` is left out when the ticket waits for no turn.

An open build ticket never stops, hides or restarts a proof's count (src/proof-typed.mjs `lockOf`, src/proof-look.mjs `lockOn`). Tickets are
children of the line, never of the proof. A build ticket has a job other than `review`, `report` and `filing`, and is
not a gate; it is open until its stage is done or stopped, or its intent closed or cancelled. `lockOn` gives `{ locked, waitsFor, open }`
and is the one place that decides: `waitsFor` and `open` count the open build tickets under the line (they hold the line's close), and
`locked` says whether the proof may be read meanwhile. `locked` is true only for a `judged-text` proof on a clock faster than a day
(src/proof-typed.mjs `locksReads`), because each of its reads pays for an agent: it is never due a check, takes no check-in, its mark
carries the state `locked` and `lock`, and its `nextCheck` is null. Every other proof, whatever its source, is read on its clock while
tickets are open: its check-ins count, its mark carries `lock` (the count of open build tickets) beside its real state, and the
mark's `since` and `from` move only when the proof's source or machine changes or a met line opens again, never when a ticket opens or
closes. The clock and its start keep running through open tickets. A proof checked "again at once" after a fix waits until no build
ticket under the line is open. An unread source files no fix while a build ticket under the line is open: the source may not exist yet.
The count judges the run that stands now: a bad reading sets it to 0, also while the proof is met and waits for a ticket. A met proof
closes its line only at the close gate: no build ticket under the line is open and one good check-in was made after the last merge
under it. Until then the line stays open, the proof is still read, and no `proof met` event is written.
A proof whose source is a command, or that runs at most once a day (src/proof-typed.mjs `redWhileOpen`), has its check-in that misses
the target after a build ticket under the line is done red once for each such ticket, with the state `missed after fix`: the proof check
may file the next fix while other tickets under the line are open. It files nothing while the proof's own fix is open, nor a ticket
whose title repeats an open build ticket under the line.

The store reads and writes a line's check-ins with `checkIns(outcome, line)` and `addCheckIns(outcome, line, checkIns)` (they were
`samples` and `addSamples`); stored rows keep their entry kind `sample`, so every row written before still reads.

The typed proof (src/proof-typed.mjs) is the only proof. A proof is `{ target, window, trigger, source, readOn }`, with an optional `watchOnly` (only `true`: no work can make the line true, so it is watched with no session ticket) and an optional `measure`: at most 120 characters of plain words for what the target counts or what is true, read after "Goal:". No count or bar reads it, a change of it is no edit, and a save that sends none keeps the line's while the target and source stay. `target` is
`"yes"` or `{ comparison, number, unit }`, with the comparison one of =, !=, <, <=, >, >= and the unit one of count, percent, seconds,
minutes, hours, days, bytes, dollars. `window` is null (one check-in meets the proof) or `{ count, unit, reason }` in minutes, hours or
days, always with its reason. `trigger` is a clock (`{ type: "clock", every, unit }`, or `{ type: "clock", at: "HH:MM", day? }`) or an
event the engine hears (`{ type: "event", event }`, the event one of `ticket-done`, `pr-merged`, `ci-finished`, `release-published`,
`run-ended`, `report-landed`, `proof-met`; `proof-met` also names its `line`). `source` is `{ type, ... }` with the fields of its type:
`pull-request` (repo, number), `ci-check` (repo, workflow, branch), `github-query` (repo or owner, query: `owner` is a user or organisation for a search with no repository), `web-page` (url,
read), `file` (path, read), `command` (command, read), `board-query` (query), `metric` (provider, name) or `judged-text` (text, question, evidence). `evidence` is 1 to 5 typed sources, each with its fields and a `select`, that code reads and fingerprints (src/proof-print.mjs): the text with every time and run id left out, hashed. A judged read starts an agent only on the first read, when the fingerprint changed, or after a failed read once its back-off passed; a clock alone starts none, and a skipped read stores no check-in and never makes a line late. Every proof door refuses a new or changed judged-text proof with no evidence, or with evidence code cannot fingerprint (a `judged-text` item, a source with no selector, a file or command not read on `engine Mac`), naming `source.evidence`. An old judged proof with no evidence is read at most once a day. Every type but `judged-text` also has `select`, the selector code runs on what the source gives (src/proof-select.mjs): `number` (a command that prints one number), `field:<path>` (a JSON field; `field:<path>=<text>` is 1 when it equals the text), `count:<path>` (the length of a JSON list) or `match:<regex>` (the number of lines that match). Every proof door (`proofsFaults`, an `addProof`, the edit route) refuses a typed proof with no valid `select`, naming `source.select`. A typed proof is read by code (src/proof-code-read.mjs) with no model session, on the engine Mac or whatever machine can read it; a source code cannot read then (a file on another machine, a page that is down, no value at the path) stores an unread check-in with the reason and starts no session and no why step. A proof moved from a typed source to `judged-text` loosens it (the owner's edit only). `readOn` is
`anywhere` or a named machine: `engine Mac` (`ENGINE_MACHINE`, the Mac the engine runs on, always one) or a machine of `filing.machines`; a file or command source needs a machine. `proofFaults(proof, { machines, repos, select })` (`select: true` at the doors)
returns each missing or wrong field by name (with `repos` given, a bare repository name not among them is refused), `[{ field, reason }]`. A check-in is `{ value, made }` (yes, no or a number; a stored 1
or 0 of a `"yes"` proof reads as yes or no), `{ skipped: <reason>, made }` or `{ unread: <reason>, made }`; `checkInOf` also reads a
stored sample row. `proofState(proof, checkIns, now, { locked })` gives `locked`, `waiting` or `met`: with no window
one value that meets the target meets it; with a window the values that meet it must run, with no miss between them, from the first
to one made a window later, and a miss starts the run again, also after the run was long enough: the run that stands now is judged. Skipped and unread check-ins never count for or against the target. A proof has no `not met` state and no due date: it
waits for as long as it takes (a line's `not met` is a review's verdict only).

**What a reader draws.** A proof may also carry `kind` (`count`, `streak`, `list` or `before-after`: how the number is drawn; with none
the app chooses from the target) and `items` (`{ path, name, ok, is?, url? }`: where the named things behind the number are in the JSON
text the source already gives; `path` is a dotted path to a list, `""` the whole text; `name`, `ok` and `url` are dotted paths inside
one item; an item passes when `ok` is true, or, with `is`, when the value equals that text). `items` is refused for `judged-text` and
with the `number` and `match` selectors, whose text is no JSON: print JSON and use `field:` or `count:`. No count reads `kind` or
`items`, a change of one is no edit and restarts no count, and a save that sends none keeps the line's while the target and source
stay. The read that gives the value also gives the items: a value check-in may carry `items` (`[{ name, ok, url? }]`, at most 50,
each name at most 120 characters, `url` http or https only) and `itemsCut` (how many were left out; what does not pass is kept first). A fault in reading items never
changes the value and never makes the check unread: the check-in is stored without them. A command source may also leave a JSON list in the file named by `OF_CHECKIN_DETAIL` (at most 100 entries); the check-in keeps it as `detail`.

The proof scheduler (src/proof-schedule.mjs) decides on each tick when a proof is due; it starts nothing, and its output is the list
of outcomes with due proofs (`dueProofs(db)`: `[{ outcome, at, lines }]`). It reads only unlocked proofs of open outcomes, from their
typed trigger (an event the engine does not hear is not scheduled). A proof is locked while a build ticket under its line is not done only when its reads cost an agent (`locksReads`).
A clock is due when its time comes, counted from the unlock. An event is due when it arrives after the proof's last check, read from
the events the engine already stores: a ticket read as closed (`ticket-done`), `pr.merged`, `check.finished`, `release.published` (any
ticket), a run that ended (`run-ended`), and two the engine writes: `proof.met` (a proof line turned met, once per line) and
`report.landed` (a done report was saved). Both name the outcome as their ticket, and both are stored as handled: no event handler
reads them and nothing wakes for them. The scheduler reads only the lines that carry a proof, never the whole board's lines. A proof
with a lock and a `proof-met` trigger waits for the later of the two. Each outcome has at most one pending check: a proof that falls
due while it is pending adds nothing, and `checkEnded(db, outcome)` ends it. The engine's timer wakes for the earliest due clock of an
outcome with no pending check. No webhook or public address is needed; webhooks only make the events come sooner.

**Edit a proof.** `GET /api/tickets/:id/lines/:line/proof` reads one line's typed proof (`:line` is its number or its key), and
`PUT` with `{ "proof": <the whole typed proof>, "by": "owner" | "<agent name>" }` saves it through the one proof writer
(src/proof-write.mjs). Both answer `{ line, key, proof, state, waitsOn, reason, lock, checkIns, edits, baseline, stalled, goalDate, next }` (`TypedProofView` in docs/openapi.json).
Both `PUT` and the trial refuse a ticket that is not an outcome with 409 and code `not_an_outcome`: the reply names the outcome ticket to use when the work ticket belongs to one, and nothing is stored. A save runs the filing check and answers 400 with code `proof_refused` and each fault in `details`, or `no_by` with no `by`. A
loosening (a value meets the new target and not the old, a target of another kind or unit, a shorter window or no window) is taken
only from the owner: from anyone else it answers 403 with code `owner_only`, and nothing is written; an agent may tighten. No check-in
is ever deleted. A new target judges the stored check-ins again (those since the last source change); a new source or `readOn` keeps
every earlier check-in as history (`counts: false`) and the count starts again from the save; any other change keeps the count. Right
after a save the engine counts the line again from the stored check-ins, so a shorter window or an easier target can meet it then.
Each edit is kept on the line in `edits`: `[{ by, at, changes: [{ field, from, to }] }]`, oldest first; a first proof is no edit.
`typedProof` on each line of `GET /api/tickets/:id` is the same view: `state` is `locked`, `waiting` or `met` from the
engine's live count, `lock` is `{ locked, waitsFor }`, and each check-in is `{ kind, value?, reason?, made, source?, counts }`,
`reason` naming why a check-in was `skipped` or `unread`. A look stores a skipped check-in as `{ skipped: <reason> }`.
These fields are facts for a reader. None sets a state, files anything or asks the owner:
- `waitsOn`: null unless the proof is waiting, else one of `first-check` (no value yet), `target` (the newest value misses), `window`
  (good so far, the window is not complete), `tickets` (the count is complete and build tickets are open), `last-check` (the count is
  complete and needs one good check after the last merge) or `date` (the line runs until a date in its words).
- `baseline`: `{ value, made, beforeWork }`, the oldest value of the present source, when there are 2 or more values, else null.
  `beforeWork` is true when it was read before the first build ticket under the line was done, or none is done.
- `stalled`: `{ since, days }` when the proof waits on `target` and its value has not moved for 14 days or more, over at least 2
  value check-ins (`since`: when the present value was first read), else null.
- `goalDate`: a date the line's own words hold (an ISO date, "within N days" or "weeks", "until <date>"), in ms, else null. A "within"
  date is the line's stored `due`, and null once the owner answered "Watch 30 more days", which moves it.

**Try an edit.** `POST /api/tickets/:id/lines/:line/proof/trial` with `{ "proof": <the whole typed proof>, "by": "owner" | "<agent name>" }`
writes nothing and answers what `PUT` would: 200 with `{ ok, faults: [{ field, reason }], loosens: [text], restarts, kept, dropped,
view }`. `view` is the typed proof as it would be right after the save, with `next`: the trial runs the save and its count and takes
both back, so the two cannot differ. `loosens` names each loosening (from the owner they are no fault). `restarts` is true when the
source or `readOn` changes, so the count starts again; `kept` and `dropped` count the readings that count now and still would, or no
longer would. A draft the save would refuse is 200 with `ok: false`, its `faults`, `view: null`, `restarts: false` and both counts 0.
A trial makes the next list read slower, so call it when the person stops editing or asks, never on each key.
It is 400 `no_by` with no `by`, 404 for no such line, and 409 for a line with no proof (`no_proof`) or a closed outcome (`closed`).

**The answer that settled a line.** Each line of both reads may carry `pick`: `{ ticket, round, at }` or null, on a met line that an
answer of the owner settled: the ticket and round its `settled` names (a waived line), else, for a proof with target `yes` and trigger
`ticket-done`, his newest answer on a done ticket under the line (never one the engine decided for him). The question and its options
are in that ticket's entries. `GET /api/tickets` leaves `pick` out on a line with no proof and no pick.

**Remove a line's proof.** `DELETE /api/tickets/:id/lines/:line/proof` with `{ by: "owner", reason, pick? }` takes the proof off a line that needs none, with a reason of at most 200 characters (the reason a new outcome's line gives in place of a proof). The line keeps the reason (`removed: { by, at, reason, pick }`), its check-ins stay as history, and no check is scheduled. With `pick` true (the default) the last recorded answer of his on a done ticket under the line meets it as a waived line; an answer on a ticket that is still open or was cancelled (a round turned down, a side question) does not, and neither does a done ticket with no answer. With `pick: false` the outcome's whole review judges it once its tickets are done, also when they were done before the removal. A met line stays met (409 `met`). A build session gets 403 `owner_only`, as does any `by` but `owner`; no reason is 400 `no_reason`, one over 200 characters 400 `reason_long`; no proof, a met line or a closed outcome is 409.

**Remove many proofs.** `DELETE /api/tickets/:id/proofs` with `{ by: "owner", lines: [{ line, reason, pick? }] }` does the same for a list. Each line is taken or refused on its own: 200 with `results: [{ line, taken, code?, why? }]`. A caller that is not the owner is refused whole (403).

**Mark a line met by hand.** `POST /api/tickets/:id/lines/:line/met` with `{ by: "owner", reason }` stores one open line met, as a waived line: `settled: { kind: "waived", ticket, round: null, by, at, reason }`, so every reader shows who, when and why. The proof (target, hold and source) does not change. A build session gets 403 `owner_only`, as does any `by` but `owner`; no reason is 400 with code `no_reason`; a met line or a closed outcome is 409.

**Check a proof now.** `POST /api/tickets/:id/lines/:line/check` saves the press and answers 202 at once, for a proof that code reads and for one an agent reads: `{ read: "code" | "queued", press, joined, proof }`, and the press id again in the `x-press` header. The read then runs in the background with the limits it has (5 minutes for a command), and its check-in is stored when it ends: the last of `proof.checkIns`, a value or unread with the reason. A judged-text proof is queued, and the next tick starts the proof check run for it, in a paused or full work stream too, with its `next` `{ kind: "running", manual: true }`. A press is one record (`checkpress:` in the store): the proof, the time of the press, the time of the answer, the start and end of the read, whether scheduled reads were held or waiting at the press, the front process's times (when it got the request, when it sent the answer) and how it ended: a `value`, `unread` with its reason (a failure or a timeout), or `lost`. When the front process cuts or refuses a check request it stores a press that ended as lost (`POST /api/check-presses/lost`) and it stores the time of each answer (`PUT /api/check-presses/:id/sent`); both are for the owner's token. A second press on a line whose press has not ended joins it (`joined: true`) and starts no second read, and an engine that starts again reads each press that has not ended once more. `outcome-factory proof presses --ended|--started` counts the records. The check-in is stored manual (`manual: true`, `counts:
false`): it is shown, but it never counts for or against the target, files no why step or ticket, and moves no schedule. A line the
outcome's pending check already holds is read by that check and counts as usual when an agent reads it (202 with `read: "queued"`); when code reads it, the press reads it at once, stores it as the scheduled read (counted as that read is) and takes the line out of the pending check, so it is not read twice. A pressed code read starts at once, outside the limit of scheduled reads and while they are held; at most 4 pressed reads run at once, and a fifth's press record says `waits: "a free place"` until one ends. A pressed agent read goes ahead of every scheduled check and its record says `waits: "an account"` (with `why`) until a run starts; while the engine or its work stream is paused, or after 50 minutes with no free account, it ends as unread with that reason, counts nothing in `proof presses --ended` and resets nothing. A queued check whose run ends with no reading (it
failed, was cancelled, or an open question came to watch the line) stores one unread manual check-in with the reason. 409 with code
`no_proof`, `met`, `locked` (the message gives how many build tickets block it), `held` (an open question watches the line), `busy`
(a counted check of the line is already asked, or a press of the other kind has not ended), `closed`, or, no more, `engine_paused` (kept for a caller of the read itself: the route answers 202 and ends the press as unread: the owner's pause, the
capacity wait or the guard; the message gives which).

Each Done-when line carries a key in brackets at its end in the tracker, such as `Linear wins [linear-wins]`; the record gives it as `key` and `text` has it taken off. The engine makes a key from the line's first words and writes it to the tracker when a line has none; a key stays when its line is reworded or moved. A child ticket ties to one line by that key in its title, read on every tracker read, so a ticket filed by hand ties and a rebuilt database gets every tie back. A child whose title names no key, a key no line has, or two keys carries `tie` (`none`, `unknown` or `several`); it still runs. The review heals a flag with `ties: [{ ticket, line }]`: the engine puts that line's key in the child's title. A tie stored before keys existed gets its key in the child's title once.

Each ticket the review writes may give `line`: the outcome's Done-when line it serves (`tickets: [{ title, body, line, blockedBy }]`). A ticket may give `outcome`, a later outcome to file it under: the line it serves moves there with it. A ticket blocked by work of an outcome that already waits on this one is sent back once, then filed under that later outcome by the engine.
The engine stores it on the child (`line` on the ticket, null when none); the tracker does not keep it, so a tracker pull or
webhook never clears it. The `outcome.children` step gives the review each child's `line`.

An outcome can file new work, and the shape is decided by the outcome review's own agent session, not by the engine. The review
runbook's `filing` step (`outcome.filing`) gives that session its context in the step output `filing`: `preferences` (the rules
from the config's `filing.preferences` that apply, in order), `candidates` (the open outcome heads of the workstream it may extend:
the reviewed outcome's subtree first, then the rest of its tree, then its lane; ranked by word overlap and repo; at most 10; each
with `id`, `title`, `goal`, `lines`, `repo`), `repos` (the configured repositories) and `picks` (the owner's approved audit findings
that wait for a shape, with the owner's `answer`). The review's verdict `files` (beside `met`, `more` and `ask`) carries
`files: [<plan node>]`, a recursive tree (`schemas/plan.json`): `{ title, goal, lines, line, repo, reuse, answer, children: [node] }`
for an outcome head (a node with children) and `{ title, body, done, repo, line, needs, key, job }` for a ticket (a node without).
Heads nest as deep as fits (at most 4 levels and 60 nodes). The engine only validates and executes it (`fileTree` in
`src/outcome-file.mjs`; `fileOutcome` is its one-level form): heads get job `review` and a `## Done when` list, tickets their own
`## Done when` and `repo` label, every node the `line` of its parent it serves, Backlog state and an idempotency key (the head is
recorded as `made` on its parent, a ticket on its head), so a repeat files nothing. Every filed title is sentence case, never a
key or a slug. `reuse` names an open outcome id from `candidates`: its new `lines` are added to its text through the tracker's
`updateBody` and the children join it. A reuse that is closed, unknown, not a candidate or an ancestor of the source is refused and
the node is filed new (the verdict output lists `refused`). There is no title match. `after` on a new top node names the open
outcomes or tickets it waits on, from `queue` (the open top outcomes of the work stream in graph order) and `open`: they become
its blockers, and a new outcome at the top of a work stream is placed right behind the last of them. A closed or unknown id, a gate,
and the source or its ancestors are dropped. A plan the schema or the rules refuse (depth,
size, sibling keys, `needs` that name no earlier sibling) goes back to the same review step once, with the reason, as an
instruction; the second refusal is filed by the deterministic fallback: one outcome holding the leaves of the plan, or, for the
owner's picks, the shape the audit-pick preference names (`shape: per-repo`: one outcome per repository under one compound outcome
named for the audit, or one outcome for one repository). A `files` item with no children is a request (`request`, `why`): the
fallback files it as one outcome. The owner's words that asked for it are kept as a `need` entry on the source ticket:
`{ kind: 'new-outcome', title, why, source, answer, outcome, plan }`.

Consolidation: a picked finding is not always one ticket. A node may list `covers` (picked finding keys it settles; stored as a `covers`
entry on the filed ticket), the root may list `skipped: [{ key, why, ticket }]` (findings an open ticket already names) and one
`ask: { text, choices, suggestion, evidence, covers }` (an owner choice, raised as a question on the outcome, never filed). The `filing`
context also lists `open`, the open tickets of the outcome's tree. The fallback merges picks of one repository that name the same file.

An approved audit pick no longer files at once. The answer is recorded as a `pick` entry on the audit ticket (`{ ticket, round,
title, answer, repo, line, findings: [{ key, title, body, done, repo }] }`) and the audit ends; the outcome review of the outcome
that holds the audit then runs with the answer and the findings in its `filing` context and the `audit-pick` preferences, and its
`files` plan files them. A `need` entry on the audit ticket (`need:pick:<audit>:<round>`) marks the pick filed. A review that gives
no plan for waiting picks (or only another verdict, other than `ask`) still files them, by the fallback: picks are never dropped.
Where picks go: a source that `filing.apart` names keeps its own fix outcome, and `filing.compound` takes the
picks into the one compound outcome. Otherwise, when the outcome that holds the audit is open and has the Done-when line the pick serves
(the finding's `line`, else the pick's), each picked finding (or each leaf of the review's plan for it) is a ticket under that outcome, on
that line, never a root outcome beside it. Its blockers follow the outcome's order: the audit it came from while that audit is open, and an
open fix of the same repository, picked earlier, that names one of the same files. A ticket whose picked keys a ticket under the outcome
already covers (`covers`) is not filed again, from the pick path or from a review's `tickets` (a review ticket may list `covers`). Its
`need` entry is `{ kind: 'tickets', outcome: <the holder>, plan: { under, line, tickets } }`. A pick that names no line gets one fix outcome
inside the open source, on its fix line; only a source that is no longer open gets it beside the source.
An audit with no outcome head above it files its picks at once by the same fallback. `filing.preferences` in the config is an
ordered list of short rules, each a string or `{ rule, source, workstream, lane, shape }` (`source`: `review` or `audit-pick`;
`shape`: `single` or `per-repo`, read by the fallback); with none, the audit-pick rule is the default.

A runbook step may carry `label`: a short line in plain present tense (`Writing the change`, `Waiting for the merge`). A ticket's
`now` and every step row (`GET /api/runs/:id`, the stream's `step` messages) carry the label from the runbook the run started
with, or null.
A ticket's `now` also carries `holder`, one word for who holds the step now: `owner` (the step waits on an open question), `github` (a wait or
code step on GitHub: checks, merge, deploy, release), `spillproof` (the agent's newest call is a push, which the leak screen reads), `poolshark` (a job runner starts the step through Pool Shark
and no session has begun: it picks a login; it ends at the job line "running" or the first step line, and then the holder is `agent`; with `agent`
naming the run's preset), `agent`
(an agent step of a ticket's build; `agent` then names the agent preset of the run, such as `claude-code`, `codex` or `gemini-cli`, as the run recorded it) or `engine`
(every step of the engine's own jobs: review, proof check, report and filing, agent steps too; and every other step with no clear holder).

A run carries `epoch`, which a takeover (a claim, or a move to running from another state) adds one to; a job renews its claim only at the epoch
it started under, so a job that lost its run stops. A run that ends carries `end_reason`: `keep_open` (a review that wrote more work or asked, so
its outcome stays open) or `withdrawn` (the run was taken back for other work), or null. A withdrawn run carries `withdrawn_by`, the rule
that took it back: `heat` (the heat cap of the machine it ran on), `order` (an Urgent ticket the start plan cannot start needs its cell), `pause`, `sign`, `blocker`, `outcome`, `waits` (its
agent waits on other tickets), `moved` (to another repository), `fix` (an engine fix it waits on), `parked`, `settled` (an old question
closed), or the code of another hold; null on any other run and on a withdrawal from before the field. A step is written only while its run is open, and a done
step is final (a trigger refuses any other write).

When the engine takes a run back because the ticket now has an open blocker, the outcome above it is blocked, a stop sign holds it, its machine is hot, or the
engine is paused, it writes a `stopped` entry on the ticket: `{ run, reason, on, outcome? }` with the time in `at`. `reason` is `blocker`
(`on` lists the open blockers), `outcome` (`outcome` names the blocked outcome above it, `on` its blockers), `sign` (`on` holds the signed
outcome's id), `pause` (`on` is empty) or `heat` (`on` names the machine that is hot). Every ticket carries the latest one as `stopped` (`{ run, reason, on, outcome?, at }`) until its next
run starts, else null, so the board shows it as stopped, not failed. A stop is no failure: the ticket is ready again, and nothing counts a
retry or a failure. A run taken back only because other work ranks ahead, or that the tracker stopped, writes none.

An event whose handling fails is tried again after 5 s, 30 s, 2 min and 10 min. The fifth failure is final: the event is marked handled and is
not tried again. The engine records that once, as a `finding` entry on the event's ticket (`event <type> failed: <error>`; a failed note is
kept as a note with its text), so a dead event is visible on its ticket.

## Reports

`GET /api/reports/:outcome` returns the outcome's done report (`schemas/report.json`), each of its `repos` marked `private` true or false from GitHub (kept an hour; no mark when no configured repository matches or GitHub does not answer), with each impact measure read
again from its source on every call: `npm` (metric `downloads`, the default, over `from`..`to` or the last week; or
`version`, or `distTags`, the count of dist-tags other than latest), `github` (ref `owner/name`; metric `stars`, the default, `forks`, `releases` or `mergedPullRequests` over
`from`..`to`, through the [GitHub kernel](reference/serve.md#github-calls)) and `runlog` (ref a ticket id, its runs and those of every ticket under it, or `*` for
all; metric `runs`, the default, `done`, `failed` or `minutes`) and `engine` (ref a ticket id; metric `children`, the
default, `done`, `stopped` or `open`: its child tickets by stage, counted from the database). These are the only kinds
and metrics the report shape allows: a report with any other is refused when it is saved. Each measure carries `read`,
the time its value was read, and `stale`. A source that fails or gives no answer in 15 seconds keeps the saved value and
its saved `read`, with `stale: true` and the `error`; the other measures still load.
A `command` measure (ref the name of an entry of the config's `adapters.reportCommands`; metric the label of a number the command prints; `from`, `to`, and `beforeFrom`, `beforeTo` for the earlier window) is read the same way and also carries `before`, the number for the earlier window. One whose command is not listed, fails or prints no such number is left out of the answer, not marked stale.
Nothing read is saved: no cache outlives the request. No report: `404`.
`GET /api/reports/:outcome?preview=1` reads the preview of an outcome that is still open instead (`404` before one is made). `POST /api/tickets/:id/report?preview=1` asks for it (`202`), for an open outcome only; without `preview`, an open outcome still answers `409`. A preview is never saved as the report and closes nothing.
Its `work` holds six counts, read from the board on every call and when the report is saved: `ticketsDone` (child
tickets done), `filed` (child tickets an engine run filed while the outcome ran: a later review round, a watch or a chat
ask, not the plan's, nor those of the first review round that filed when the outcome had no plan), `fixes` (the items of the report's `fixes` list), `reviews` (the outcome's review runs), `cancelled` (child
tickets cancelled and not done) and `outcomesFiled` (new outcomes filed by the outcome or its child tickets).
Its `constraints` (`{text, result}`) list the owner's orders: the rulings of the outcome's ticket text (its `## Rulings` bullets)
and his notes on the outcome and its child tickets that the engine read as instructions, each with whether it held and why; an order the report's agent left out after one send-back has the result
"Not checked: the report did not say whether this held.". An outcome with no order may have no `constraints`.
Its `buildingMs`, read from the board the same way, is the time the runs of the outcome and its child tickets worked, from
each start to its end, overlaps counted once and the report's own runs left out. The release the header shows is the first of
`changed.releases` (`package`, `version`), which the report's agent reads from npm or GitHub.

## Notes

```
POST /api/tickets/T-1/notes
{ "text": "use the blue one", "key": "optional-unique-key" }
```

Answers `201 { key, added: true }`. Send the same `key` again and nothing more is added (`200`, `added: false`).
Without a key the server makes one. The next tick reads the note as an answer to an open question, a new question, or an
instruction. A comment on the tracker is never read.

A note may also carry `spot`: `{ picture, x, y, w, h }`, a picture of the open question (its hash) and a box as parts of the picture's width and height. The engine cuts that part out of the picture, keeps the cut on the ticket as a file, and gives the build the note, the cut and the name of the change the picture shows, at its next step. The note answers nothing and stops nothing. A spot outside the picture, on a picture that is not in the question, or on a ticket with no open question is refused with 400. A note without a spot works as before.

## What's new

`GET /api/notes?since=1.4.0` answers `{ entries }`: the notes feed of the newest release (shape: `schemas/notes.json`), app and engine
notes, newest first, with only the entries of versions newer than `since`. Without `since`, every entry. No entry has an
audience: an older feed's `audience` is dropped when the engine reads it. Each entry holds `version`,
`date`, `title` (2 to 6 words on what the user can now do; every entry has one), `sentence` (the note, one sentence), `picture` (an https link to its drawn
picture, which never moves; absent when it has none), `svg` (the text of that svg file, from the installed package; absent when the package holds none) and `steps` (an older entry's in-app walkthrough: a list of `{ target, text, until? }`; a new
entry has none). An older feed is read in this shape: its `line` is the
sentence, a still is the picture, and a motion is dropped.
The app keeps the version it last showed and sends it as `since`, so it shows what is new since it was last opened. The release packs the feed and the svg of every entry into the package (`notes/`), so a fresh install answers from disk with no network, and only entries up to the installed version. A checkout or an older install reads
the feed from `releases/latest/download/notes.json` of the repository it updates from and keeps a good read 5 minutes. No release
or no feed answers an empty list; a `since` that is not a version is `400`, a failed read `502`, an engine with no updater `409`.

`GET /api/notes/pictures/:tag/:name` answers one note's drawn picture, a file of the repository's release `tag` that a feed
entry's `picture` links, as `image/svg+xml`. GitHub serves release files as octet-stream, which no browser draws in an `<img>`, so the
app shows each picture through this route. It needs no token, reads only the repository's own release files, refuses a name that is no
`.svg`, a file over 512 KB or one that is no svg (502), and keeps each picture in memory once read.

## Version

`GET /api/version` answers `version` (the engine package), `api` (the API version) and `page`, the app page the engine serves:
`source` (`pinned`, a copy that a page release or update wrote; `checkout`, a git working checkout; `dev`, the app's dev link of a
checkout), `commit` and `branch` (from the page's `page.json`, else from git), and `stamp` (the page release version, its commit time).
`page` is `null` when the engine serves no page. A `checkout` page changes when any session switches that checkout's branch.

After the merge of page work (a pull request that changes `web/` in the repository whose `web/page.json` holds the app page), the
build's report says `Not live` in place of `Done` while the served page does not hold the merge commit, and names both.

## npm setup

A build that needs npm setup asks once, with typed fields, when its release is ready. A package that is set up or put off raises no card.

`GET /api/not-now` lists what the owner put off with Not now, for any question that has commands and for an npm setup card. Each row is `{ key, thing, choice, at, ticket, start }`: the thing asked (the repository and the commands), the choice he pressed ("Not now", or a choice that declines such as "Leave it archived"), the time, the ticket that asked and the button that starts it. The key is the repository and the list of commands, never the ticket and never the words, so a later ticket that asks the same thing raises no question: its build is told to take its way for "no" and the ticket carries a note. Two lists that are not the same list are asked again. `POST /api/not-now/start` with `{ key }` clears the entry, asks its question again on the ticket that asked and starts the work of each ticket that ended for it (a parked ticket is unparked; a done one stays done and one new linked ticket carries the work; `opened` names the tickets that run it); it answers `200 { key, opened, round? }`, 400 without a key, 403 to a build session or 404 when the key is not put off. An npm setup entry starts its setup.

`POST /api/npm-setup/start` with `{ package }` is Set up npm on the quiet row of a package the owner put off. It clears the put-off, records the setup as running and starts again the work of each ticket that ended for it, as above, so the release runs after the setup. It answers `200 { package, opened }`, 400 without a package name, or 404 when the package is not put off and no ticket ended for it.

`POST /api/npm-setup/run` with `{ package }` runs the npm setup steps of a package from the first step not done: check the machine, sign in, claim the name, add the trusted publisher, start the release (`src/npm-run.mjs`). It answers `202 { package, started }`, 400 without a package name, 404 when no setup is recorded, or 409 while one runs. `POST /api/npm-setup/stop` with `{ package }` ends the running npm process and keeps the finished steps: `200 { package, stopped }`. Both, and `/start`, answer 403 to a build session: only the owner's press starts a setup.

`POST /api/tickets/:id/npm` is the owner's press on the npm card of that ticket's open question: Set up npm, or Try again, which starts at the step that failed. It runs the setup of the card's package and answers `202 { package, started }`, 404 with no card open, or 409 while one runs or when the setup is done. `POST /api/tickets/:id/npm/stop` ends it and keeps the finished steps. While the setup changes, the open question's `body.npm` shows `state` (`ready`, `running`, `failed`, `done`), `steps` (the four steps, each with `label`, `state` and, when failed, `reason`), `url` (npm's approval page while npm waits), `canRun` with `why`, `error`, and `run` (the release run's address once the release starts).

`GET /api/tickets/:id/run?round=<n>` gives what the card of a question's commands shows: `{ round, place, reason, machine, runnable, waits, fingerprint, run }`, with `run` null before the press and, after it, `{ state, reason, machine, pressedAt, steps: [{ command, state, code?, output?, reason? }] }`. `POST /api/tickets/:id/run` with `{ round, fingerprint, by: "owner" }` is the owner's press on Run (`src/command-run.mjs`). It runs the commands of the open question, one step each, in the place the engine picked, and stops at the first that fails; the same press again is Try again and starts from the failed or unknown step. It answers `202 { started, state }`; `200 { started: false, busy }` while a run goes on or waits for its machine, and `200 { started: false, done }` once it finished; `409` with code `card_changed` and the new `fingerprint` when the commands, the needs of each, the machine, the folder or the commit of a script differ from what the card showed (nothing runs, and the card asks again), with code `nowhere` when no place can run them (a Mac with no receiver gives `nowhere` and the card keeps Copy), or with code `no_question`; `403` for a build session, and for the chat and the supervisor, which do not send `by: "owner"` (code `not_owner_press`). `POST /api/tickets/:id/run/stop` with `{ round }` ends the process and all it started, or cancels a run that waits. A run for a Mac that is off waits and starts once when it is back; after 24 hours it ends and the card asks again. A run survives an engine restart as `unknown` at the step that ran, and nothing runs that step again without the owner's press. The output of each step is cleaned of secrets before it is stored, shown or sent to the build, and a command sees no variable of the engine or the board. A Mac runs a step through its receiver (`POST /command`, the same token): the engine signs each step with the fingerprint of the card, and the receiver refuses a request without that press. `501` while `cards.commands` is off.

## Refused calls

A timed call (the GitHub poll, the Clonometer check, the required-checks watch, the stray sweep, the screen status, the update check, the tracker pull and push, the filing of an off-tracker ticket) that GitHub or the tracker answers with a refusal no retry can clear (an HTTP 403 with no rate or write limit sign, a 404 or 410 for a thing the settings name, "Repository not found") is made once. The engine stores the call's inputs (a hash of the settings it reads, the id of this engine start and the sign-in it uses) and skips that call for that target while they stay the same. A rate or write limit, a 5xx answer, a timeout, a network fault and a 401 are no refusals and keep their timed retry. A read refused to the pool's sign-in is made once with the login in the same attempt. One alarm `engine:refused:<name>:<target>` names the call, the target and the answer; it clears at the next success, and a new refusal counts from 1.

`POST /api/alarms/:key/retry` forgets one refusal, so the next pass calls once. The key is URL-encoded and is the alarm's whole key. It answers `200 { key, retry: true }`, or 404 when no refused alarm with that key stands. Each refused alarm in `GET /api/stats` carries `retry: true`.

## Engine restart

`POST /api/engine/restart` answers `202 { restarting: true }`, then runs the same restart an update runs: running jobs are
handed over and keep running, the claim is released, and the engine exits (`75` under a supervisor, which starts it again;
on its own it starts the new process itself). The app calls it when the settings it gives the engine at start changed. A
second call while it restarts does nothing more. An engine with no updater answers `409`; an older engine `404`.

## Statuses

`GET /api/statuses` answers what the Settings > Statuses screen shows: `{ tracker, statuses, writes, asks }`. Each entry of
`statuses` is one status of the connected tracker (Linear, GitHub Issues, Jira), read now: `{ name, type, team, means, default, own }`,
`means` being what it means to the engine now (`open`, `held`, `closed`, `cancelled`, or `null` when nothing maps it, which holds the
ticket), `default` what the adapter's defaults and the tracker's categories make it, and `own` true when a saved override names it.
Each entry of `writes` is one of the five writes (`ready`, `running`, `waiting`, `done`, `stopped`): `{ stage, status, default, own, fits }`,
`status` being the status the engine moves a ticket to (`null`: none), and `fits` the statuses that status lands on in each team. A
write that two or more statuses fit in a team is an ask, `{ stage, status, fits, picked: null }`: the engine never guesses. While it is
open no ticket is moved there; the write stays owed, one note on the ticket says why, and it lands once a status is picked.
`PUT /api/statuses` with `{ "in": { "<status>": "<meaning>" }, "out": { "<write>": "<status>" | null } }` saves only the overrides:
the body replaces `adapters.tracker.states` in the config file, and the tracker uses it at once, with no restart. An empty body takes
every override away. 400 for an unknown key or write, 409 with no config file or no outside tracker, 501 on the local board (no statuses),
502 when the tracker does not answer.

## Graph writes

- `PUT /api/tickets/:id/sign` with `{ "signed": true }` or `{ "signed": false }` puts a stop sign on an outcome or takes it off. The sign is the outcome's Backlog state in its tracker: on moves the outcome to Backlog; off moves it to In Progress when any ticket under it has a run or is Done, else to To Do. Nothing about the old state is stored. The outcome's open question closes and its waiting run is withdrawn, as a move to Backlog by hand does. A move out of Backlog by hand lifts the sign the same way. A signed outcome holds itself, every ticket under it and every card reached after it along the links, a Done one included (`explain` says `held: the stop sign on <id>`): nothing starts, a running run stops and keeps its commits (one whose pull request waits to merge still merges), no note is read and no question is posted or reposted there, and the tracker push writes no status over Backlog or a held ticket except Done (the write is owed until the sign is off). Other held states (Triage, any unmapped state) are no sign. Every ticket carries `signed`; an outcome head also carries `holdsWork`, true when it is signed and no card that links into it is open. 400 when `signed` is not true or false, or with code `not_outcome` when the ticket is not an outcome; 404 when the ticket is unknown; 502 when the tracker refuses the move.
- `PUT /api/tickets/:id/blockers` with `{ "add": [ids], "remove": [ids] }` puts blockers on a ticket or takes them off. The tracker that owns the ticket writes the relation (a repeat changes nothing); the answer is the ticket. A block that would make a loop is refused (`cycle`), and so is one that would make two or more outcomes wait on each other through their tickets (`cycle`, the outcomes named). A link between tickets of two outcomes is refused (`crossing`): the error names the outcome link to use, and `details.link` holds it as `{ waiter, blocker }`. An outcome link with the fix outcome (`filing.alarms.under`) at either end is refused too (`crossing`): the error says to put the ticket in the outcome that needs it. A link inside one outcome, and a link between two outcomes, are taken. An unknown blocker answers `no_blocker`; an engine with no tracker answers 501.
- `PUT /api/tickets/:id/line` takes a whole number, a list of them (a ticket may serve several Done-when lines) or `null`. One line puts its key in the ticket's title (sent to the tracker on the next tick); `null` takes the keys off.
- `GET /api/tickets/:id/proofs` gives the typed proof of each Done-when line of the ticket, in line order: `{ ticket, lines: [{ line, key, proof, ... }] }`, each line as `GET /api/tickets/:id/lines/:line/proof` gives it. The front's reader answers it, and `GET /api/waiting` and the checks read below, from the database.
- `GET /api/tickets/:id/ci` answers at once from the copy it holds of the ticket's pull request and its checks (the engine keeps each copy in the database, so the front's reader answers too; a stale copy makes the front ask the engine, which asks GitHub in the background), and asks GitHub in the background (a copy older than 5 s is marked `ci_stale: true`; with none held the answer is `ci: "unknown"`, `ci_stale: true`, `ci_filling: true` and the next read has the checks): `{ pr, url, state, merge, ci, checks }`, `ci` being `pass`, `fail`, `pending` or `none`; each check is `{ name, status, conclusion, url, started, completed }`, the last two being GitHub's start and end of the check as ISO 8601, or `null` when GitHub gives none (a status without a time, an empty text or the zero time); `{ "pr": null }` for a ticket with no pull request; 501 when the engine has no GitHub access.
- `GET /api/questions?state=open|answered|all&ticket=` lists the questions with their readable wording laid over the entry. The entry is the decision record and never changes; its plain text, choices and suggestion are kept per ticket and round (`question_views`), and the ticket route and the stream's entries carry the same wording. `now.act` on a ticket says what its agent does now, in a few plain words. Each row has `holds`, the ids of every ticket the question holds (the one that carries it and each ticket that joined it, because they stopped for the same cause), and `cause` (`kind` and `key`) when the engine could read one. One answer applies to every ticket in `holds`.

## Layout

Each work stream's graph keeps its layout in the engine's database, for display only: the planner, the router and the tracker
sync never read it, and it is never written to the tracker. `GET /api/streams/:id/layout` answers `{ stream, cards, frames, notes }`,
each a map by item id: a card (keyed by outcome id) is `{ x, y, w, h }`, a frame `{ title, x, y, w, h, members, size }` (`members`: the
outcome ids of its cards), a note (keyed by the outcome id of its card) `{ text, w, h, size }`. `size` is the text size of the frame
title or the note, one of `S`, `M`, `L` or `XL`; a write may leave it out, and a missing size reads as `M`. `PUT /api/streams/:id/layout/:kind/:item`
writes one item (`kind` is `cards`, `frames` or `notes`) and `DELETE` on the same path takes it away; both answer the whole layout.
The last write of an item wins, and writes to other items are kept. A write that breaks a frame rule is refused with `409`
`layout_refused` and nothing is written: two frames overlap, a card is in two frames, a frame is narrower or lower than its cards
take together, or a note is over 80 characters (the header note of the graph, whose item id starts with `stream:`, may hold 4,000 characters, new lines kept as sent; the message names the limit that applies). Its `details` holds `problems` (`{ rule, item, message }`, `rule` being `overlap`,
`two_frames`, `too_small` or `note_too_long`) and `layout`, the stored layout, which the client loads in place of its own. An
unknown work stream is `404`; an unknown kind, a wrong field or a size outside `S`, `M`, `L` and `XL` is `400`.
Each accepted write or delete sends a `layout` event on `GET /api/stream` that names the work stream; a refused write sends none.
The front process confirms a save from a reader thread's own connection, so a board pass that holds the engine's thread never delays it (`x-saved-by: reader`); it then tells the engine with `POST /api/streams/:id/layout-saved` (owner only), which sends the `layout` event. The save goes to a reader thread whether or not the window sends an `Origin` header (a browser page does on every save). A reader that is down or does not answer in 350 ms is left for the next reader thread, and only when none is left does the engine get the save; a save that nobody confirms within 1 s is refused with 503 and `saveRefused`, naming why, and the old value is kept. A lane save (`POST /api/lanes/:id`) and a settings save (`POST /api/config`) are confirmed the same way; the settings save then tells the engine with `POST /api/config-saved` (owner only), which takes the pause from the file. A save that the front refuses (the engine is restarting, away or silent) answers 503 with `saveRefused` and a `reason`, inside 1 s.

## Questions

A question entry's `body` is a typed record:

```
{ "text": "Which logo?", "class": "brand", "need": { "kind": "ticket" }, "suggestion": "Round", "evidence": ["the mark is round"],
  "choices": [{ "label": "Round" }, { "label": "Square", "description": "sharp corners" }],
  "attachments": [{ "hash": "<sha-256>", "name": "logo.png", "type": "image/png" }] }
```

Each attachment also carries `bytes`, and a picture (PNG, JPEG, GIF or WebP) its `width` and `height` in pixels, so the app holds the right space before the picture loads. The engine reads them from the stored file once, when it stores the question, and keeps them: a read of the question list, of one question (`GET /api/tickets/:id`) and of a ticket's files (`POST /api/tickets/:id/attachments` and the `attachment` entries of the ticket) sends them without opening a file. A JPEG turned by its orientation mark gives its sides as it is drawn. A field is left out when it is not known (a file that is no picture has no width and height; a broken picture has none): it is never 0 and never a guess. A question open before this change gets its sizes in one background pass after the engine starts; a file it cannot read is skipped. A question is announced only when each of its files is stored: one that names a file the engine does not hold is refused.

`need` says what must stay true for the answer to matter, and every question has one: the engine refuses a question with none. Its `kind` is one of:

| kind | ids | the answer matters while |
|---|---|---|
| `step` | `step` (`<runbook>/<step>`) | the ticket is open and no run of it has passed, been sent back, redone or dropped that step since the ask. A run that was only withdrawn (order, pause, heat, a stop sign, age) leaves the need holding, and the next run of the step waits on the same question. A question a step failed or blocked on never takes `ticket`. |
| `blocker` | `blocker` | the blocker is stopped (not cancelled) and still holds the ticket |
| `parked` | `tickets` | any of the parked tickets it names is still parked |
| `repository` | none | the ticket has no repo label and no child tickets |
| `stream` | none | the outcome has no stream label and no repository |
| `budget` | none | the Actions budget still holds a waiting pull request |
| `billing` | `repo` | the ticket is open |
| `ticket` | none | the ticket stays open: approvals, picks and the outbound screen |

No flag is stored. `needEnded` computes from the steps, blockers and tickets as they are now whether a need is over. One pass, `settleUnneeded`, runs at start, after each read of events and in each unstick pass. It closes each open question whose need is over with the note `settled:<ticket>:<round>` and the reason, which goes to the tracker ticket as any note does. A question with joined tickets stays while any of them needs it. A pause or a restart changes no need, and a repeat of the pass writes nothing. The pass keeps the time it first ran and the time it last ran (`unneeded:first`, `unneeded:last`). An answer that arrives after the close is kept as a note. The outbound screen question keeps its own settle function and has need `ticket`. A question has no age limit. At the first start each open question without a need takes one from what holds it (the step of a run that names its round, or the marker of an unstick rule), else `ticket`.

A question from the outbound screen also holds `screen`: the hash of the exact lines it stopped, with choices
`Send them` (the lines go out as they are), `Take them out` (the agent deletes them from the change and sends it again)
and `Stop` (nothing goes out; the run ends). When the stopped lines are the whole change, or lie only in protected paths its
ticket names, the question says so and never suggests `Take them out`: it suggests `Send them` when the ticket names the paths,
else `Stop`. A branch left with no change after `Take them out` has nothing to land. After `Take them out`, a stop that only the protected-path rule raises, in commits the branch holds although its last state no longer has the lines, is cleared by the engine: it writes the unpushed commits again without them. A commit already on GitHub is not rewritten, and the question says the lines are only in an earlier commit. A key or a private word is never cleared this way. An open question stored before 2026-12-13 with the labels `Approve`, `Remove the lines`
and `Refuse` is shown with the current labels from the next engine start; one stopped only by removed lines is closed
and its ticket runs again. An answer stored with an old label keeps its meaning. A stop whose only rule is an added
credential first goes back to the builder once, with no question: the line has the shape of a credential, so a made-up sample is
built at run time and a real key is removed. The owner is asked only when the same files stop again; that question names the
file and the count of lines, says the builder already tried, and for a test or fixture adds `Rewrite the sample` (the builder gets
the same words again), which it suggests. The engine pushes no build branch: the agent pushes it, and a pre-push hook of its session runs the screen on the
branch's diff (protected paths, an added credential, a private word; removed lines never stop it). A stop refuses the push
and says why, the agent fixes it and pushes again, and no question opens. Only a stop for a protected path alone is the owner's to
allow: the agent leaves its commits as they are and ends its turn, the engine screens the branch and asks this question, and the
step waits for the answer. `Send them` starts the agent again, and its hook then passes exactly those lines; after any other answer
the agent starts again with the answer as its reason, and the push stays refused. A step on another machine has no such hook, so
its branch is screened when the step ends. Before the engine writes a comment or a ticket's
text it screens that text for private words. A private word is never asked about: a comment and a new ticket for a public
place get the generic phrase in its place. An open question that only private words raised is closed at engine start, and
its ticket runs again. The question names the rule. `Send them` lets those exact lines through, on this run and later
ones; a changed line asks again. After `Stop`, lines that the branch still holds end the step as `refused` with the reason. Settings, in the config's
`screen`: `protected` (path globs, none by default), `maxDeletions` (still read, and ignored), `hosts` (hosts that are never new) and
`wordsFile` (a private word list, one regular expression a line, kept outside every repository; a file set but
missing, unreadable or empty refuses) and `wordsSources` (the files or folders the list is made from; a list older than
one of them is stale and refuses, see [screen](reference/screen.md)) and `status` (a commit status context, such as `public-scan`, for a repository rule that requires it: every 10 minutes the engine screens the head of each open pull request that does not carry it yet, whoever pushed it, and posts `success` when clean or `failure` when the screen stops it; not set posts none) and `tracker` (false: the tracker is private, so its comments are not screened for private words) and `pictureFolders` (the folders where a new picture or video may be added, a list or an object of lists by repository name with `*` for the rest; a new picture or video anywhere else is refused by its path and never asked about or read, and a changed existing one passes; not set: no folder rule, an empty list: no folder is allowed). `outcome-factory screen history <repo>` names each commit of a repository whose message,
added lines or file names hold a private word, before the repository goes public.

A question has `text` and `body`. `text` is the title: one whole question of at most 120 characters, on one line,
never cut and never ending in "...". `body` is the detail in plain words: what is asked, why, and what each answer
changes; it is absent when the title says it all. Show the title, then the body under it. An agent question whose title is
too long or is no question is sent back to the agent once; after that the engine splits it at a sentence (the first whole
question is the title, the rest goes to the body). Older questions may hold their detail in `evidence` and have no `body`.
`PUT /api/questions/:ticket` takes `body` as well, and splits a long `text` the same way.

`class` is the owner's class of the question: `money`, `client data`, `brand`, `security`, `accounts`, `deletion`,
`release`, `owner` (a call that is his by its kind: a pick of findings, a plan or report approval, keep or stop a late
watch, a hand step) or `other` (a config may give its own list; any other value is `other`). A question of class `other`
is not posted when one of its choices carries `"undoable": true` and not `"needsOwner": true`: the engine takes that
choice (the suggestion first), closes the question with it, and writes an entry of kind `decision` (`question`, `choice`,
`why`) on the ticket. The tracker ticket gets one comment with the question, the choice and why, in place of the
question; the same check runs before a failure question is posted. `suggestion` is the recommendation and `evidence` a line
or a list of lines that back it. A question without both is refused, so a bare ask never reaches the owner; older
questions may lack them. Older questions may hold choices as plain strings; read a string as its label. A choice may
carry one picture in `image`, or several in `images`: `[{ "label": "Add", "image": "<sha-256>" }, { "label": "Held", "image": "<sha-256>" }]`,
one for each screen or state, returned in the order the agent gave them; draw each from `GET /api/blobs/:hash` under its label. An
agent's picture more than 4 times wider than high (several screens stitched into one strip) is sent back once, to be split. A pick-one
question whose option pictures look the same, or whose before and after looks the same or does not say which side is which, is sent
back to its agent and never posted (twice; a third such question fails the step). An attachment is a blob:
show it from `GET /api/blobs/:hash`. Pictures are never inline in `text`. The tracker comment and chat post of a
question link each attachment at `webhooks.publicUrl` when it is set, else at the engine's local address.
An agent that ends blocked names its attachments as file paths in its worktree (`"attachments": ["shot.png"]` in
its RESULT); the engine stores each as a blob. A path outside the worktree is dropped. An outcome review whose verdict is
`ask` names them in `question.attachments`; a review of a ticket with no repository runs in a folder of its own.

A question can name a **page**: `"page": {"path": "<an HTML file of the worktree>", "title": "<short title>"}` beside `attachments`, in the agent's RESULT
and in `question` of an outcome review. The engine keeps the page and every local file it uses (pictures, videos, styles, scripts, linked local pages,
also those reached with `../`) in the blob store before the worktree goes; a page made on a remote machine comes back with its branch (commit it, or put
it under `.report/`). A file the page names that is missing, a path outside the worktree, or a page over 100 MB sends the question back to the agent once,
with the names. The question holds `page: { title, id, entry, files, count, bytes }`, `files` mapping each kept path to its blob hash, so the page stays as
long as the question does. `GET /api/questions/:ticket/:round/page` (token as every route) returns its `url`: a host of its own that names the page,
`<ticket id>-<page title>.page.localhost:<port>` (lower case; letters, digits and hyphens; at most 63 characters before `.page`, which a browser needs; a second page of one ticket, or a title that shortens to the same text, gets `-2`, `-3` at the end; a title with no Latin letter gives the ticket id and the page's file name, or `page`). The engine keeps the map from each name to its page and names a page kept earlier at start, so a page has the same address for good. A name that maps to no page answers `404`. The old 64 character host still answers but no read gives it out. The host is
another origin than the engine's, which is another origin than the engine's, so a script in the page cannot read the token or call the API (its policy also allows
only its own files). Only a request from the engine machine with no proxy header opens it; it is never public and its address holds no secret. Videos answer
range requests with 206. `GET /api/blobs/:hash` is as before: HTML downloads and never shows.

**A press of Open page** is checked and recorded. Before it opens a tab, the app calls `POST /api/questions/:ticket/:round/press` with `{ "place": "needs"|"graph"|"sheet" }`. The engine writes the start record, asks for the page at its own host name (a real request) and answers `{ ok: true, url, press }`, or `{ ok: false, reason, press }` with one plain sentence: the page was removed, the page server did not start, or the engine is stopping. When nothing answers at the page's address, the engine starts the page server and waits up to 10 seconds. The app then calls `POST /api/presses/:id/end` with `{ "result": "loaded"|"reason"|"failed", "title", "url" }` (`id` is `press`): `loaded` means the new tab showed the page's own title at the recorded address, `reason` that the app showed the sentence. The app calls the same two steps as `POST /api/tickets/:id/page/press` with `{ round, url }` and `POST /api/tickets/:id/page/press/end` with `{ press, loaded }`; a press that gets a reason is ended by the engine at once. `outcome-factory questions check presses` counts them ([questions](reference/questions.md)). `GET /api/chat-opens` gives `{ count, why }`, the count `outcome-factory questions check chat-opens` prints and its `--why` lines, read from the live store; the command reads it when `OF_ENGINE_ADDRESS` and `OF_ENGINE_TOKEN` are set, so a machine whose own store is empty or old never prints a 0 the live presses do not hold. `GET /api/presses` gives the same report from the live store: `{ count, missing, rows }`, the count, each case still missing and one row for each press, newest first; the command reads it when `OF_ENGINE_ADDRESS` and `OF_ENGINE_TOKEN` are set, and reads the store on its own machine otherwise. It is new in API 0.26.0. The API version of the press calls is 0.18.0.

A question the outbound screen stopped (`screen` set, title "Let this change go out?") has a `body` in plain words: what the change does (the build's own summary, or only how many files and lines the stopped part holds), why it was stopped, and what each choice does for it. It holds no code, path or rule name. The stopped lines are in `code`: an array with one entry for each file, `{ path, lines }`, its lines in order, each `{ sign, gone, text }` with `sign` `added`, `removed` or `other`, and `gone` true when only an earlier commit holds the line. A line shaped like a key, or one that holds a private word, has `hidden` true and no `text`. The last line of `body` says how many lines are in the app, so a tracker post or an app that does not know `code` shows the plain text alone. A question stored before `code` existed has none and is answered the same way.

A question can ask for a preview of its commit: `preview: { commit }` (a commit sha of 7 to 40 hexadecimal characters; an agent gives it in its RESULT line beside `page`).
`POST /api/chat-presses` with `{ ticket, place }` records the start of a press on Chat about this question and answers `201` with `{ id, at }`. `place` is `needs` (the Needs page), `graph` or `mac` (the Mac app). `POST /api/chat-presses/:id/end` with `{ outcome, reason? }` records its end (`reason` is optional text, kept to 200 characters, shown in `--why` for a failed press): `ready` (the field takes text and Send can be pressed), `closed` (the closed note showed) or `failed`; a second end answers `409`. Each press keeps one start record and one end record, and `outcome-factory questions check chat-opens` counts them. The engine's own planted press uses the same two calls on the planted questions (`planted-chat-open`, `planted-chat-closed`): they are no tickets, `GET /api/questions/:ticket/chat` answers for them with no messages, and `POST` refuses them with `409`, so no model is called. API version 0.17.0.

One chat serves every object that has a contract (`src/chat-kinds.mjs`): a kind is `question` or `proof`. `GET /api/chats/contracts` lists each contract: its `noun`, an `example` message, the `files` it takes and its `acts`, each with its label, its engine `route` or the named app `form` it opens, whether it needs a reason, whether it is a quick action, the `body` it sends and what it `takes` from a proposal (`text` for an edit, `ticket` for a filing). A question lists no action: a chat never answers it. A proof lists Check now, Check and count (the check route with `{ "count": true }`: the reading counts as a scheduled one does, shows who asked and moves no schedule), Mark met and Remove (each needs a reason), Open the edit (the Edit proof form, with the proposed text) and File the ticket (`POST /api/tickets/:id/lines/:line/file`, which files the proposed ticket under that line through the one ticket door). The app reads this one list. `GET /api/chats/:kind/:id` reads the chat of one object (a question's id is its ticket; a proof's id is `<outcome>:<line key>`, so an edited proof keeps its chat) with its `messages`, whether it is `open`, the words that say it is read only when it is closed, and its `acts` with their routes filled in. A met proof, a removed proof and an answered or closed question are read only; when a met proof opens again, the same chat opens again. `POST /api/chats/:kind/:id` with `{ text }` (and `files`: up to four `{ hash, transcript? }`, each a file already added to the object's ticket with `POST /api/tickets/:id/attachments`, for a proof the outcome; a voice note carries its `transcript`), or `{ retry: "<message id>" }` for a failed message, answers `200` with an AI SDK UI message stream (protocol v1): `start`, `text-start`, `text-delta`, `text-end`, one `tool-input-available` for each action the reply proposes, `finish`, then `[DONE]`. A reply that fails sends an `error` chunk instead. Stop (closing the connection) ends the reply and keeps the part that came, marked `stopped`. A reply that sends nothing for 90 seconds, or that a dropped connection or a restart cuts, ends as failed, keeps its part (`partial`) and is sent again with `retry`. A proposed action is a tool call and nothing more: the engine runs none, and an action that is not in the contract is dropped. It runs only when the owner presses it, through that action's own route. The reply agent gets a picture and a PDF as files it sees, a text file and a voice note's transcript as text, and is told the name of each file it cannot read. A file over 20 MB answers `413` and a kind the contract does not take answers `415`, each with the answer box's words, `details.text` holding the message text; the message stays in the chat marked failed. A closed chat answers `409`, a message that already has its reply answers `409`, and no such kind, object or message answers `404`. `POST /api/chat-presses` also takes `{ kind, id, place, version }` for any kind with a contract (`place` may be `outcome`), and its end is sent the same way; a press on a question is also kept in the question record that `questions check chat-opens` reads.

`GET /api/questions/:ticket/chat` reads the chat of a ticket's questions: one chat across all its rounds, oldest message first, each with `from` (`owner` or `agent`), `text` and `at`. It reads the same after a restart and after a new round opens, and it reads when the question is closed. `POST /api/questions/:ticket/chat` with `{ text }` sends the owner's message to a read-only reply agent that uses the outcome chat's model setting. A message never goes through the answer: it records no answer, starts no round and changes no work. A closed question refuses a new message with 409. When the reply fails, the message stays and reads `status: "failed"`; send it again with `{ retry: "<message id>" }`. An answer sends the chat as it stands to the cell agent, the owner's words marked as his and the reply agent's as advice. A reply that comes after the answer shows in the chat and does not reach the cell agent.

`POST /api/questions/:ticket/:round/preview` starts it, `GET` reads its state and `DELETE` stops it; all need the engine's token. The engine makes a clean worktree at
the commit, runs the repository's setup (`install`), starts the server on a free port of 127.0.0.1 and answers `ready` with its `url` only when the page answers.
The state is `starting`, `ready` (with `url`) or `failed` (with `error` and `output`, the last 20 lines of the server's output). A second `POST` returns the running
preview. `GET` and `POST` count as use: a preview with no request for 30 minutes stops, and so does one whose question is answered, and the engine's stop stops all.
At most 3 run at once, and a new one stops the oldest unused one. The command, its folder and its setup come only from the repository's `preview` setting
(`adapters.repos.<name>.preview`), never from a question, a ticket or the page, and the server's environment holds no engine token or secret. `409` means the
repository has no preview command (the question's check says so, so the agent gives a page), `400` means the question names no commit, `503` means
this machine is hot and none starts now. A preview takes no build slot.
The app makes the same start and stop as `POST` and `DELETE /api/tickets/:id/preview` with `{ round }` (the open question when left out). While a preview
exists, `GET /api/tickets/:id` gives its state in the question's `body.preview`: `state`, `commit`, `url`, `error` and `output` (one text), and that
read counts as use. With no preview running it holds only `commit`. The question list never carries the state. API version 0.22.0.

A research or plan result is a **document**: a Markdown file (`.md`, at most 2 MB) that the agent writes at
`.report/<name>.md` and never commits. Its attachment is `{ "hash", "name", "type": "text/markdown", "title" }`, `title` being
its first heading. Read or save it from `GET /api/blobs/:hash?name=<name>`, which answers `text/markdown; charset=utf-8` with
`content-disposition: attachment; filename="<name>"`. A question that names a document that is not there is sent back to the
agent, and one with fewer than 2 described choices is sent back once. The agent that reads the answer gets the document's text
with it. An agent whose ticket says no repository change ends its RESULT with `"noChange": true`: no push and no pull
request follow. A branch that holds commits of its own is a finished build instead: the engine drops `noChange`, takes the newest commit of the branch and goes on to the landing.

A build whose change can be seen (it says `"seen": true`, or its branch changes a page or style file, a file in a folder of
views, or a Swift file that holds a view or a window; a tool or a data reader in Swift draws nothing) ends a done with
`"images"` (screenshots of the built app, the audit's picture check) and, when the ticket or an outcome above it has a `Mock:`
line, `"mock"` (one line per difference, or `["matches"]`). A done without them is sent back once, naming the files that made
it ask; then the run fails as blocked. When no changed file draws, the build may answer `"seen": false` with `"seenWhy"` (one
line of reason): the engine keeps the reason on the ticket. On a branch that changes a view it is refused. The screenshots go on the ticket and in the pull request body, never into the repository.

An outcome review's line about something seen (a `Mock:` row under it, `"seen": true` on its entry, or a line that names a
screen part when the outcome has a mock) gives `"screens"`: one reading for each state of the mock, `{state, image, card:
"live"|"seeded", differences}` or `{state, notChecked}`. A met with no screenshot, with a state not read, or with a state not
checked is sent back once. A difference sets the line not met and files a fix ticket under it. The screenshots are kept on the
outcome and named in the line's evidence.

Each document attached to a question gets a version per ticket and file name: `version` (1, 2, ...), `date` (`YYYY-MM-DD`)
and `change` (one line on what changed, from the agent's `"change"`; `First version` for v1). The same bytes asked again keep
their version. The question text and its approve choices (a label such as Approve, Build or Apply) name it as `<name> v<n>`.
Build notes, `<plan>.build-notes.md`, are no second plan: they carry `notes: true`, `plan` and their plan's version.
`GET /api/questions` adds `replaced: true` to a version that a later question of the ticket revised; earlier versions stay
stored. A ticket filed after the owner approved a plan starts with `Follows plan <name> v<n> (<date>): <link to the file>`.
A question is posted to the tracker each tick while it is open and no `{ "posted": "tracker" }` note (key `qt:<ticket>:<round>`, added when the comment lands) exists, so it lands once. A post that keeps failing, or that the outbound screen refuses, leaves one alarm on its ticket. The question asks to be answered in the app.
Every answer (from the app, the API or chat) is posted under its question on the tracker ticket as `Answer to question <round> on <ticket>: <choice>: <text>`, keyed `a:<ticket>:<round>`, so it lands once. The answer takes effect when it is stored; the post follows at the next tick and is tried again on each tick until it lands, also after a restart. A post that keeps failing leaves one alarm on its ticket.

Answer with a choice, free text, or both:

```
POST /api/tickets/T-1/answer
{ "round": 1, "choice": "Square", "text": "with a thin border" }
```

Answers `201 { round, added: true }`; the round's answer entry has `body: { choice, text }`. A round that already
has its answer adds nothing when the request repeats the stored answer (`200`, `added: false`, with the stored `answer`); a different
choice or text answers `409` with code `answer_conflict`. `409` when the ticket has no question in that round, `400` for a
choice the question does not offer or for neither a choice nor text. A free note still goes to `/notes`.

The app also sends `"by": "owner"` and, for a new page or file card, `"card": "page"` or `"file"`. The answer entry then keeps `by` and `card` beside `choice` and `text`; the proof of the real-reviews-used line counts them. The old card sends no `card`, and an answer by the supervisor or a build, or to a planted test question, never keeps either field.

[`outcome-factory answer`](reference/answer.md) sends `"by": "owner"` and `"via": "command"`. The answer entry keeps `via`, so this answer can be told apart from one sent in the app, and its tracker post ends with `(sent with outcome-factory answer)`. It sends no `card`.

### What changed in a file since the version read

A question that carries a plan or report gives each versioned file a `since` field. The engine keeps, for each ticket and file name, the versions the owner read: a version is read when he answers the question that held it, or when the app reports that he closed its card after he opened its text. An answer or a close from a build session or the chat marks nothing (`403`). The card compares with the last read version older than the one it shows, so a second look at the same question still shows the changes.

```
POST /api/tickets/T-1/files/read
{ "round": 2, "name": "plan.md" }
```

Answers `200 { name, version, added }`; `409` when that round has no such file. `since` is `{ "whole": "first" }` when no older version was read, `{ "whole": "most" }` when more than half of the parts changed (the whole file is then the change), else `{ "from": <version>, "changes": [...], "removed": [...] }`. Each change has `status` (`added`, `changed` or `moved`), `kind` (heading, paragraph, item, row or code), the `heading` it is under, its new `text`, and its `old` text (a changed part) or `from` heading (a moved part). A change of only spaces or line ends is no change.

## Stats

```json
{
  "stages": { "done": 2, "new": 1 },
  "lanes": [{ "id": "main", "used": 1, "slots": 2 }],
  "slots": { "used": 1, "total": 3, "burst": { "used": 0, "total": 0 } },
  "claim_to_done": {
    "last5": { "ms": [100, 90, 80, 70, 60], "avg_ms": 80 },
    "prev5": { "ms": [50, 40, 30, 20, 10], "avg_ms": 30 }
  }
}
```

`used` counts the runs that do work, the same count the planner and `/api/lanes` use: a run that only re-checks a wait holds no slot. `slots.used` and `slots.total` are this Mac and the other machine: the busy local and remote cells of `GET /api/cells`, side jobs aside. `slots.burst` is Railway: `used` counts the runs on a Railway cell, and `total` is the Railway limit while a burst is open, never fewer than the cells that exist.

Claim-to-done is `ended - started` of runs that ended `done`, newest first: the last 5, then the 5 before.

`pull_requests`: `{ opened, merged, open }`, counts only. `opened` and `merged` are the pull requests the engine opened and merged since the install began, each once; neither goes down. A merge counts when the engine or GitHub recorded it, or when its run ended done before the engine first recorded a merge. `open` is how many on the engine's branches are open now. The engine stores them on the pass over stale pull requests, about every 5 minutes, from the lists that pass already reads; `opened` and `merged` are counted again at most once an hour. The field is left out until a pass has run, and `open` is left out unless the list of every repository has been read.

`tracker_limit` (Linear): `{ until, remaining, calls }`. `until` is the end of the tracker's rate limit, or `null` when none holds; `calls` lists the tracker calls of the last hour by kind (`issues`, `issueUpdate`, ...), most first. While a limit holds, the board shows one line with its end and the kind that used the most calls.

`proof_wait`: `{ last, avg_ms, max_ms }` of the newest 10 proof checks, newest first. Each entry of `last` is `{ run, outcome, at, started, waited_ms, held?, manual? }`: `at` is when the check was taken, `started` when its run started, `waited_ms` the wait between them, and `held` what held it while it waited (a check that started at once has none). A check takes one slot of this Mac and one of its work stream, and waits while either has none. `outcome-factory proof waits` prints the newest 20.

## Waiting on

`GET /api/waiting` gives what each proof line that is not met waits on, for every open outcome:

```json
{
  "made": 1767225600000,
  "lines": {
    "G-1:2": { "blocked": false, "rows": [
      { "what": "The nightly count", "url": "https://github.com/o/r/blob/HEAD/jobs/count.yml#L4", "ticket": null, "line": null, "state": null,
        "expected": 1767260400000, "exact": true, "purpose": "Counts the posts", "job": "count", "runsOn": "a cloud host", "schedule": "every day 9:30 AM UTC", "resolves": [] },
      { "what": "Posts get their reads", "url": null, "ticket": "G-7", "line": 1, "state": "r", "expected": null, "exact": false, "resolves": [] }
    ] }
  }
}
```

The proof check writes these rows on every check of an unmet line (`src/waiting.mjs`), so they are as fresh as the check. What code knows it writes itself: the open tickets under the line, what the source still counts (`6 more published notes (4 of 10 so far)`), the next look of an outcome that only watches, the next check of the line (its time, or the event that wakes it, last), and one row when a stop sign holds the outcome. A work stream that is off still gets its rows, with a first row on each of its lines that says it is off; that row is worked out when the route is read and is never kept.

What needs a model (a scheduled run that brings the data, a release, a file that schedules it) comes from the proof check's own agent step (`index/proof-check.md`): its answer carries `waitingOn` beside the check-ins, and the engine keeps only rows that link to something real (a file of the repository that is there, a GitHub address, or an open ticket of the facts). A check that code reads has no agent, so it leaves its check pending for one run that reads no proof and only gives that answer. `expected` is worked out by the engine from the clock schedule the file declares (`exact`), or is an estimate the agent gave for a job that repeats, kept only while it is ahead.

The agent is asked only when the outcome has no answer yet, its facts changed (the failing items, its open tickets and their stages, how the last read went), a time an answer named has passed, or a ticket it named is closed. An answer the engine cannot read is left out, and the last rows stay until the facts change. The route reads only the kept rows, and the board only when a work stream is off. `state` is the named ticket's stage now. It is new in API 0.27.0; an older engine answers 404 and the page shows no rows.

## Throughput

`GET /api/throughput` gives every figure the Home page needs in one read, so a phone on a mobile network reads the board's tickets and run history no more. It is under 50 KB on a board of 5,000 tickets and answers in under 200 ms. The queue is played forward in the scheduler's own order (Urgent first, then the [work stream order](reference/lanes.md#which-stream-starts-first), the outcome's turn and the ticket's rank), with each place's slots, the machine total and the blockers. Each ticket takes the measured slot hours of its job, so every hour is an estimate that moves as work finishes. The answer is kept with the board and built again when the board changes.

```json
{
  "at": 1766400000000,
  "paused": false,
  "rates": { "days": 7, "hours": { "build": 0.34, "review": 0.23 }, "unitsPerHour": 0.57,
             "measured": { "build": false, "review": false, "units": false }, "tickets": { "build": 0, "review": 0 }, "agentHours": 0 },
  "streams": [
    { "id": "main", "slots": 2, "used": 1, "off": false, "n": 12, "work": 4.1, "hours": 2.4,
      "run": [[0, 1.2], [1.9, 2.4]],
      "waits": [{ "from": 1.2, "to": 1.9, "after": "web" }],
      "add": 0.8, "holds": [{ "from": "web", "work": 0.7, "hours": 0.8 }] }
  ],
  "factory": {
    "hours": 2.4, "add": 0.9, "work": 4.1, "freed": 1.0, "n": 12, "open": 30, "held": 14, "queued": 9.3,
    "parked": { "n": 3, "hours": 1.0 }, "heldBy": { "owner step": 0.6, "ring": 0.7 },
    "pace": { "added": 1.2, "done": 1.0, "addedN": 70, "doneN": 60, "hours": 24, "ratio": 1.2 },
    "units": { "points": [[0, 180]], "refills": [{ "at": 30, "add": 80 }], "uses": 40, "out": null, "hours": 168, "perHour": 0.57 },
    "credit": { "points": [[0, 300]], "refills": [{ "at": 100, "add": 200 }], "expires": [{ "at": 172, "lost": 60, "told": true }], "day": 4.2, "hours": 720 }
  }
}
```

For each work stream (a paused one, `off`, shows what it would run on its own slots): `slots` and `used` (slots in use now); `run`, its stretches of work as `[from, to]` in hours from now with no answer from you; `waits`, each pause between two stretches with `after`, the work stream it waits for (`null` when the pause is its own order); `add`, the hours your answers add; and `holds`, the work stream of each question that holds some of its work, with the agent-hours it holds and the hours of `add` they cause. Each stream also has `peak` (the most slots it fills at once), `filed` and `soon` (its stretches split into filed work and expected work), `more` and `lines` (the agent-hours and count of expected work), and its `waits` also name `proof` (the outcome and line whose proof the pause waits for) or `why` (`slot`, `later` or `work`). The plan counts the work still expected (one row for each unmet Done-when line, at the rate of the outcomes finished over 7 days), each line's proof, and what waits on the blockers of a whole outcome, as the Home page does. A ticket held until its own time (a watch, a later try) is the one thing it does not delay. For the factory: `hours` without you, `dry`, `add` (the hours your answers add), `freedMore` (the expected part of the work your answers free), `holdLines`, `queued` agent-hours of open work, filed and expected, `parked` (work of a paused work stream; `paused` and `stopped` split the held work by cause), `heldBy` (agent-hours held for good, by reason: `paused`, `stopped`, `not ready`, `owner step`, `ring` for a ring of tickets that wait on each other), and `pace`, the agent-hours added each hour against those done each hour over the last 24 hours (above 1, work arrives faster than it is finished). A finished ticket counts at the end of its last run, not at its `updated`, which also moves when it is edited later. `selfFiled`, the agent-hours of fixes the factory filed while a review (`review`) or a proof check (`proof`) judged an outcome over the last 7 days, with `open` (not yet done), `n` tickets and `hours` (168); and `finishedOutcomes`, one `{ id, lines, ended }` for each outcome finished over the last 7 days (its count of Done-when lines and the end of its last run in ms), which is all the page needs to work out the work still expected. Both only add fields. `turns` lists each ticket that waits for a turn to open a pull request: its `ticket` id and the fields of its `wait` (see the ticket's `explain` above).

`rates` are measured on the last 7 days of finished work: a run counts as slot hours from its start to its end, cut at 2 hours, so a run that only waited is not work. The usage units per agent-hour stay at the fixed 0.57 (`measured.units` is `false`): the engine keeps no history of the units a run used. A job with fewer than 5 finished tickets in the window keeps its fixed rate (`measured` says which). `units` and `credit` are `null` when `GET /api/meters` has no such source. `units.points` and `credit.points` are `[hour, left]` every 6 and 24 hours. `credit.expires` lists each grant that expires with money left; `told` is `true` when the source gave the day (`expiresAt` of the key), `false` when the engine counted it (a grant lasts 33 days).

`home` holds what the page takes from the board, the slots, the work streams, the questions and the meters, so it reads no list: `urgent` (the urgent tickets still open, each `{ id, title, state }`), `busy` (each ticket at work: `ticket`, `stream`, outcome `outcome` title and `minutes`), `slots` (the limits, as in `GET /api/stats`), `paused`, `streams` (`id`, `name`, `slots` and the counts `questions`, `signs` and `ideas`, the open outcomes in the stage `new`), and `units` and `credit` left. It is worked out from what the engine holds and starts no read. The machine meters stay in `GET /api/meters`, and one outcome's tickets in `GET /api/tickets/:id`. The list of values is `HOME_VALUES` in `src/home-read.mjs`, and `tests/home-read.test.mjs` checks the answer against it.

The stream sends `throughput` (`{ change, figures }`) only when a figure of the answer moved, at most once in 2 seconds, with only the figures that moved; a passing minute is no change (`home.busy[].started` is the start time the page counts up from). The forecast of the queue is worked out again at most every 5 seconds, and only while a window is open. With no window open nothing is sent. After a config reload, read `GET /api/throughput` again.

## Meters

`GET /api/meters` reads the machine the engine runs on. This machine's figures are at most about a second old; nothing runs on a timer.

```json
{
  "host": { "cores": 12 },
  "cpu": { "busy": 30 },
  "load": { "one": 5.1, "five": 6.0, "fifteen": 6.4 },
  "memory": { "total": 17179869184, "free": 8589934592 },
  "disk": { "total": 494384795648, "free": 43227361280 },
  "thermal": { "state": "cool", "since": 1796860800000, "exact": true, "from": "engine" },
  "units": { "total": 400, "left": 135, "used": 165, "unread": 100, "accounts": [], "out": [] },
  "credit": { "usd": 120.5, "keys": [{ "label": "1", "usd": 120.5, "nextAt": null }] },
  "remote": { "host": { "cores": 10 }, "cpu": { "busy": 40 }, "load": { "one": 3.2 }, "memory": { "total": 17179869184, "free": 8589934592 } }
}
```

A credit key may also give `expiresAt` (when the grant in hand ends, a date or a time in ms): `GET /api/throughput` uses it for the day that grant expires, and counts 33 days from the grant when it is not given.

`thermal` comes from the load guard unless the config names a source. `units`, `credit` and `remote` are present only with a source under `meters` in the config (see the template README); until the first answer they say `{ "reading": true }`, and a source that cannot be read says `{ "error": "..." }` in a fixed sentence. A source's period is `everySec` (units 120 s, credit 600 s, thermal 10 s, remote 15 s). `remote` is the machine that takes remote slots: its source prints `{ "cores": 10, "load": 3.2, "busy": 40, "memory": { "total": 0, "free": 0 } }` (`busy` is optional). It can add `name` (what you call that machine, up to 24 characters), `disk` (`{ "total": 0, "free": 0 }`), `thermal` (`"hot"` or `"cool"`), `load5` and `load15`. Nothing else it prints is shown. The engine keeps since when that machine is hot or cool, as it does for its own: `remote.thermal` is `{ "state", "since", "exact" }`, and `exact: false` means at least since then. With `"stream": true` a source's command stays running and prints one reading per line, and the newest line is the value: use it for `remote` to see a new figure each second. It starts with the first reader and stops 30 seconds after the last. `procs` lists the five programs using the most processor and memory, by name only.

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

event: layout
data: {"change":44,"stream":"main"}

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
followed by a `board` signal: reload the ticket list on it. So is an `entry` message of kind `question`, `answer` or `finding` (they set a ticket's explain and the hold of every ticket of a repository). A line that a re-read removed sends no message; the `board`
signal covers it. A `step` message sends no `board` signal and no `ticket` message: a client that shows a ticket's `now`
updates it from the `step` messages of `now.run` (each carries `label`), and reads `now` again on the next ticket list.
With the `changes` memory change on (it ships off and turns on only with a passed trial: `outcome-factory trial check changes`), no
change sends `board`. The engine holds the rows it last sent, as the full ticket list gives them, and after each change (a ticket, run,
outcome, line or entry, a lane setting or a config reload) it sends a `ticket` message for each row that moved: the ticket the change
touched and each other ticket whose lane, explain, order or lines it moved. The read of the stored marks every 10 seconds sends the
rows a clock time moved (a capacity wait that ended, a look that fell due). A window that holds the full list and applies each `ticket`
message holds the full list. A row the list no longer has sends `board`. A reconnect that missed a change or
a row a clock time moved, any number from before a restart, and the moment the change turns on send `reset`: read the whole list again.
Settings that are no row also send a message: after `POST /api/config` (pause), `PUT /api/lanes`, `POST /api/lanes/:id` or a
config reload, the stream sends `config` (its `id:` is a new number from the same counter) and then `board`. Reload
`/api/config`, `/api/lanes` and `/api/stats` on `config`; `GET /api/throughput` also on `throughput`. It is not replayed after a gap; a client that reconnects reloads them.
A change of the gate (the guard reason or the capacity wait, which move the reason of every waiting row and no row of a table) sends `board` and `throughput` when the changes memory change is off; with it on, the `ticket` messages carry the moved rows.
An accepted `PUT` or `DELETE` on `/api/streams/:id/layout/:kind/:item` sends `layout` (`{ change, stream }`, its `id:` a new number
from the same counter, with no `board` signal): reload `GET /api/streams/:stream/layout`. A refused write sends none. It is not
replayed after a gap; a client that reconnects reloads the layout it shows.
Each committed change is pushed as it happens: the engine publishes every write to tickets, runs, steps and
entries, and a write from another process (a job, the command line) reaches it through the wake file
(a file the writing process touches after each commit; the server watches it and reads the rows changed since its last change number). A write that rolled back is never sent. The server sends a `: beat` comment every 15 seconds. In a browser, `new EventSource('/api/stream')` reconnects by itself.

A `: beat` comment and a read of the stored marks every 10 seconds keep a dropped
notification from stalling the stream.

## CORS

A page the engine serves may call the API from its own origin. A front end on another origin or port must be listed in the config.
To allow other origins, set `"cors": ["https://ui.example"]` in the config (`"*"` allows any).
`GET /api/alive` is answered by the engine alone: `{ alive, pass, passAgeMs }`, the age of the engine's last pass. The engine is away when its socket takes no call, or when it took one and said nothing for 30 seconds; a busy engine is not away, and a call waits for it. When the engine is away, the front process answers a list from its last answer (tickets, questions, runs, lanes, next, stats, throughput, meters and cells; a read of one thing is the engine's) with the headers `x-engine-away: true` and `x-engine-away-since` (when it went away), and answers any other request at once with `503 { error: "engine away", engineAway: true, since }`, so the window can hold a save. A save that carries an `idempotency-key` header lands once: the engine stores the key and its answer, a copy sent again gets that answer again (`x-replayed: true`), and a copy whose answer was lost with a stopped engine gets `409 { applied: "unknown" }` and never runs again. The engine starts the front process again within 2 seconds when it dies; after 3 deaths in a minute it raises the alarm `engine:front-dies` once and tries again with a growing wait (1 s, 2 s, 4 s, up to 1 minute). The engine never answers on the port itself, so an open window keeps its page while the front process is away.

Preflight `OPTIONS` answers `204`. The `x-total-count` and `x-change` headers are exposed. Every `/api/` answer carries `x-change`, the change number of the board when the answer was written.

## Lanes

`GET /api/lanes` gives each lane and pool with its `slots`, `used` and `mode`, the slots the scheduler uses now (`total`) and
the machine total (`cap`, the most one lane can use). `POST /api/lanes/:id` with `{ "slots": 6 }`, `{ "mode": "off" }` or both
writes the lane's config key; the scheduler and the `slots` of `/api/stats` use it on the next tick, with no restart. Slots of
the live lanes that add up to more than `cap` are not refused: the work of the stream that is [first in the order](reference/lanes.md#which-stream-starts-first) goes first. A lane with `0` slots starts
nothing until it has a slot again.

`GET /api/lanes` and `GET /api/cells` also give `heat`: `machines`, the machines that are hot now (`this machine`, or the other
machine by the `name` its meter gives, else `the other machine`), and `slots`, `{ local, remote? }`, each `{ settings, total }`: the
Settings slots of that machine and the slots it may fill now. A machine's hot or cool reading limits only its own slots: the
engine machine's verdict file cuts the local slots, and the other machine's meter (its `thermal`) cuts the remote slots, beside
its load guard; with no reading of it only the load guard applies. Each cut is 1 at a time, down to 1, and each rise 1 after a
cool spell. A Railway cell has no heat rule. `heat.total` of `GET /api/stats` is the Settings total less what heat cut from each machine.

`GET /api/cells` also gives `free` (one entry `{kind, code, why}` for each free slot, so its length is the slot count less the busy slots) and `waiting` (one entry `{ticket, title, code, why}` for each ready or waiting ticket). The `code` of a free slot is one of `starts-next`, `no-ready-ticket`, `none-may-run-here`, `machine-down`, `over-load`, `no-fresh-sheet`, `heat`; the `why` of a ticket is the text on its card. The `why` of a free slot is one short line; an entry with `none-may-run-here` also has `counts`, how many waiting tickets are held for each cause (`slots why` prints them under the line). A ticket is never said to wait for a slot while a free slot may host it. `GET /api/cells/unexplained` gives `{ "unexplained": n }`: the number `slots check --unexplained` prints. The cells that runs take are two lists, `local` and `remote`. A cell is `null` when it is free; else it
holds its `run`, `ticket`, `title`, `repo`, `lane` and the `step` that runs now. Without remote slots (`adapters.agent.remoteSlots`)
`remote` is empty and `local` has one cell for each slot. `side` is apart from the slots: `{ limit, runs }`, the setting `sideJobs`
and the side jobs that run on this machine now (a done report, a filing run, a watcher's look), each with its `job`. A review and a proof check are no side jobs: each holds a `local` cell. `remoteDownUntil` is set while no run is placed on the other machine,
because its last job was not taken or 3 jobs in a row failed there with the same words, with `remoteDownReason`, the reason line the job runner gave
(or the words of those failures). A hold that comes once the other machine has taken no job for longer than `downSec` (no
finished step there since the first hold) raises one engine alarm (`engine:remote-down`) with that reason; a shorter outage raises
none, however many runs it held. A job service that is at capacity is a full machine, not an outage: `remoteDownUntil` is then 30 seconds
ahead, `remoteFull` says that it is full, and no outage is counted and no alarm raised. `remoteFull` gives the slots in use there, the jobs
that hold them (the ticket, or the caller's name for a job with no ticket) with how long each has run, and the tickets the engine does
not count as running there; a job service of an earlier version gives only that it is at capacity. A finished step there closes it, and the stream sends the cleared alarm (`recovered`).
`keptHere` and `pinned` are always empty objects: nothing keeps a ticket for this machine, and a run goes by the one rule ([where a run may go](reference/lanes.md#where-a-run-may-go)). They stay for the readers that check the fields are there.
`remoteHeldFor` is `"load"` while no new run is placed there because its last meter is past
`adapters.agent.remoteSlots.guard`; runs already there go on. With `adapters.agent.burst`, `burst` is the open burst (`id`, `openedAt`, `cells` asked, `running`,
`state`), or `null` when none is open, `burstCells` is the third row (each Railway cell that is `up` or `starting`, with its `commit`, `latest` (false when main has a newer change to the files the cell runs) and its `run` or
`null` when free), `burstHeldUntil` and `burstHeldReason` are set while Railway limits the engine's calls (no Railway call goes before that time), and `burstNoRoomUntil` and `burstNoRoomReason` are set while every Claude login of the Railway cells has no room (no cell starts and no job goes to Railway before that time), `limits` gives the cell limit of each source now (`remote`, `burst`) and `maxCells`. `PUT /api/cells/limits` with
`{ "remote": 6, "burst": 2 }` (either alone, a whole number of 0 or more; `null` goes back to the settings) sets each limit on its own,
with no restart, and answers with the cells; a burst limit over `maxCells` answers 400.

A build session may not change the live limits: `PUT /api/cells/limits`, `PUT /api/config/slots`, `PUT /api/lanes` and the
`slots` of `POST /api/lanes/:id` answer 403 (`build_session`) with the reason when the call comes from one, and write nothing. The
engine gives each agent session it starts `OF_RUN=<run id>`; a call is a build session's when it sends the `x-of-run` header, or
when the local process at the other end of its connection has `OF_RUN` in its environment (read with `lsof` and `ps`, or `/proc`
on Linux; a machine that cannot tell accepts the call). An outage trial runs on a second engine with its own database, port and
settings. `GET /api/config` lists the last 20 changes of the cell limits and the job runner setting (`adapters.agent.remoteSlots`)
in `runnerChanges`, newest first: each `{ at, what, by, from, to }`, `by` being `the API`, `the settings file` or
`build session <run>`, and a refused one with `refused: true`. Each change is also a line in the engine log.

`POST /api/burst/stop` is the owner's off switch for a burst ([burst](reference/burst.md)): the open burst closes and every Railway cell
stops now, a busy one too. It answers `{ closed, cells: [{ id, gone }] }`; `gone` is false for a cell Railway did not confirm gone.
Without a burst block it answers 409. The burst then stays stopped: `POST /api/burst/start` starts it again on the next tick and answers
`{ started }`, false when it was not stopped (409 without a burst block).

`PUT /api/config/slots` with any of `{ "production-mac": 4, "railway": 3, "this-mac": 6 }` sets each count it names and changes no
other, and answers all three. Each is a whole number of 0 or more (`production-mac` and `this-mac` up to 1000, `railway` up to
`burst.maxCells`), or `null` to go back to the value in the settings file; a body that breaks a rule answers 400 with that rule and
writes nothing. `production-mac` with no `adapters.agent.remoteSlots` in the config answers 409. No count limits another: no total is
stored or read. The placing rule and `GET /api/cells` take the counts at once, with no restart. A lower count stops no run there: no
new run goes there until fewer run than the count.

Every slot count is written through one function and kept in one table on the board, `slot_counts`: one row for each change, with
the time, the name (`production-mac`, `railway`, `this-mac`), the old value, the new value and the source (`app or API`, `command` or
`first start`). The old value of a row is the new value of the row before it, and the newest row of a name is the count in force. A
write of the value already in force adds no row. The rows of the old `total` and `other-mac` stay as the record: at the first start
`this-mac` is the old total less the old `other-mac`, and `production-mac` is the old `other-mac`. `PUT /api/config/slots`,
`PUT /api/cells/limits` (its `remote` is `production-mac` and its `burst` is `railway`; `null` goes back to the value in the settings
file and records that change) and `outcome-factory slots set <name> <n>` all call it, and it writes the settings file too, so the
file shows the same numbers. The engine reads the counts from the table. A hand edit of a count in the file changes nothing and is
never recorded: one alarm names both numbers and the command to run. `GET /api/config/slots` answers `{ used, changes }`: the counts
the engine uses and every row, oldest first.

`GET /api/config/models` answers `{ "models" }`: the model of each kind of job. `PUT /api/config/models` with
`{ "build": "sonnet", "review": "opus" }` changes the ones it names and answers the same shape. The jobs are `build` (every ticket
step), `review` (the outcome review, before the model its runbook names), `check` and `judge` (the proof check), `plan` and
`interpret` (the planner and short readings), and `default` for a job with none of its own. `null` takes one out. An unknown job
or a value that is no model name answers 400 and writes nothing. The change applies to the next step on every machine, with no
restart; a step that runs keeps its model. The same change in the config file (`adapters.agent.models`, `adapters.agent.model`)
is live too.

`POST /api/lanes/:id` with `{ "name": "The public app" }` sets the name people read for a work stream, in the config as the optional `name` of its
`lanes` entry. It writes that field alone: the id, the `stream:<id>` labels, layouts, slots, mode and place in the order stay. The engine
trims the name; an empty name clears it and the name made from the id comes back (`app-public` reads "App Public"). The catch-all stream can
be renamed too; a pool has no name. A name over 40 characters, with a line break, or one another work stream already reads as (case ignored,
names made from an id included) answers 400 with the reason and writes nothing. `GET /api/lanes`, `GET /api/filing` (`streams`),
`GET /api/stats` and `GET /api/throughput` (`streams`) give the `name` beside the `id`; `PUT /api/lanes` and `PUT /api/lanes/order` keep it.
A rename applies with no restart and sends the `config` message.

`PUT /api/lanes/order` with `{ "ids": ["web", "ops", "rest"] }` saves the order the app lists the work streams in and they start
work in, as the config key `laneOrder`. It names every lane id once: an unknown id, a missing one or one named twice answers 400 with the reason, the code `lane_order_refused` and `details.order`, the stored order to show again. It
writes `laneOrder` alone, so every field of every lane stays, lanes by label too. `GET /api/lanes`, `GET /api/filing` and
`GET /api/stats` list the lanes in that order; a lane the order does not name (one added later) comes after the named ones, in
config order. The first one listed [starts work first](reference/lanes.md#which-stream-starts-first). The order applies with no
restart and stops no running build. It never changes which lane a ticket goes to, or the slots.

`POST /api/filing` from a session also checks the plan's new proofs and reads each once before any write, so it can take about a minute (see [file](reference/file.md)). What it finds comes in `faults` and `notes`.

`GET /api/filing?team=<key>` answers what a draft outcome must find before it is filed: `{ team, labels, repos, key, streams, machines, open }`.
`labels` is the tracker's labels for the team and the workspace, read now (`null` when the tracker keeps no team labels), `repos`
the keys of `adapters.repos`, `streams` each work stream's `values`, and `open` each open outcome with its `stream` (the draft check reads its fates by the same rule as the filing check). With no `team`, it is the tracker's first team. 502 when
the tracker does not answer. `node scripts/check-filing.mjs --draft` reads it.

`GET /api/filing/check/:outcome` answers whether an outcome is fully filed: `{ outcome, ok, text?, atFault?, faults, notes, lines }`. Each fault is
`{ ticket, rule, text, line? }`; `rule` is one of `title`, `done-when`, `stream`, `line-title`, `line-ticket`, `serves`,
`repository`, `repo-key`, `repo-label`, `held`, `fate` (an open outcome in its work stream with no fate under `## Other
outcomes`), `fold-in` (a folded-in ticket not under it on a line), `fate-close` (a replaced or cancelled outcome still open), `crossing` (a link
between tickets of two outcomes) and `ring` (a wait of it or a ticket under it that, with the board's other links, makes outcomes wait
on each other, so none of them can ever start). A work stream that is off is a note (`stream-off`, with its `stream` id), not a
fault, and so is a wait on open work in a work stream that is off (`wait-off`, with its `stream` id and the outcome in `waitsOn`). `lines` gives each Done-when line
`{ line, reason }`, the same `reason` as `GET /api/tickets/:id`; an outcome that fails also gives `text` ("Not fully filed") and
`atFault`, the numbers of the lines at fault. 404 for no
such ticket, 502 when the tracker does not answer. `node scripts/check-filing.mjs <outcome id>` prints it.

`POST /api/filing` is the one ticket door: it files a whole outcome from one filing plan and answers with a receipt.
`outcome-factory file <plan file>` sends it (see [file](reference/file.md)). The plan is `{ key?, outcome: { title, goal, lines,
stream?, parent? }, tickets: [{ key?, title, body, done, repo, line, blockers?, priority? }], fates: [{ outcome, fate, why? }] }`. A line is a
string (the short title, a line break, its sentence) or `{ title, detail }`. A blocker is the key of a plan ticket or the id of an
open ticket. Each other open outcome of the work stream has a fate: `keep` (no link), `blocks` (the new outcome waits on it) or
`waits` (it waits on the new outcome). One the plan names no fate for is kept, and its receipt row has `defaulted: true`. A plan with `into` (an open outcome's id) in place of `outcome` adds its tickets to that
outcome, with no fates: each ticket meets the same rules, and only the faults of the plan's tickets count. The Chat tab of an
outcome (`POST /api/outcomes/:id/chat`) files through this door: a refusal comes back in the chat as a tool error that names each fault.

- The filing check above runs on the plan as it would be filed, before any write, with four rules of the plan itself: `plan`
  (no ticket, no title, two tickets with one key, an unknown parent), `blocker` (a blocker that is no plan ticket and no open
  ticket, or a ring), `fate` (a fate that is not `keep`, `blocks` or `waits`, or names no open outcome) and `screen` (a word of the private
  word list). A fault names `plan:outcome` or `plan:<ticket key>`. 422 with the faults: nothing is written.
- A plan that passes is filed through `fileChild`: the outcome, then each ticket after the plan tickets it waits on, then the
  fates. The labels are read for the team the plan files in (its parent's or its `into` outcome's team), so a `repo-label` fault
  comes in the first answer with every other one. `fileChild` itself refuses a ticket that names a line its outcome lacks or a repository with no key in `adapters.repos`.
- A ticket's `priority` is `urgent`, `high`, `medium` or `low`. The door gives it to the tracker in the write that makes the ticket, so the ticket holds it from its first moment on the board. Any other value is a `plan` fault that names the four, and nothing is filed. With none, the ticket is filed as before. A tracker with no priority of its own files the ticket anyway, and its receipt row has `priority` with `prioritySet: false`; a row whose priority was set has `prioritySet: true`. A plan sent again never resets a priority changed since, because the ticket is not written again.
- Each write has a key made from the plan's key (with no `key`, a hash of the plan). The same plan sent twice files once.
- The answer is `{ ok, status, faults, notes, receipt }`, `status` one of `filed`, `refused` and `partial`. The receipt has each
  row of the plan (`outcome`, each `ticket` with its `id`, line and `waitsOn`, each `fate`) as done or not done, and `first`: the
  first ticket of the plan and what it waits on. 502 when the tracker fails part way, with the receipt so far and `error`: send
  the same plan again and it files the rest with no copy. 409 when the engine has no tracker.
- A call from the agent of a build answers 403 and files nothing, unless its ticket's Done when says that it files tickets or it is an
  audit. The engine knows the build by its run id. `POST /api/goals` and a `ticket.upsert` for a new ticket refuse it too.

## Lessons

```
POST /api/lessons
{ "text": "Run the tests first", "scope": "all", "status": "kept", "source": "notes/testing.md" }
```

`text` is required. `scope` is `all` (default), `repo:<name>` or `board:<name>`. `status` is `proposed` (default) or `kept`. `source` is a free label of where the lesson came from.
Answers `200` with the lesson. The same text again is not an error: it answers the stored lesson, adds the source and never lowers its status.
A text the store refuses (too short, too long, a private word, no text, or another status) answers `400` with the reason. `POST /api/lessons/:id` keeps or retires a stored lesson.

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
With the Linear webhook registered, the tracker pull is a slow fallback: once per `webhooks.fallbackMinutes` (default 10),
reading only what changed since the last pull. A pull request or check on a branch named `<branchPrefix><ticket>`
is matched to that ticket.
A failed tracker pull backs off: the next pull waits `pullBackoffSeconds` (default 30) times 2 per failure in a row, at most `pullBackoffMaxMinutes` (default 15); a good pull resets it. The pull cadence is `pullEverySeconds` (default: the tracker adapter's `pollSeconds`, else 30; minimum 1).
A hook with no secret set answers `503`; a bad signature, or a Linear `webhookTimestamp` more than 60 seconds off, answers `401`.

| From | Becomes | Key |
| --- | --- | --- |
| Linear issue created or updated | `ticket.upsert` | `linear:<identifier>:<updatedAt>` |
| GitHub pull request merged | `pr.merged` | `github:<repo>#<number>:merged` |
| GitHub workflow run completed | `check.finished` | `github:<repo>:run:<id>:<attempt>` |
| GitHub release published | `release.published` | `github:<repo>:release:<id>` |

GitHub also sends pushes, commit statuses, check runs and the other pull request changes. They become no event; they tell the engine which waiting pull requests to look at ([webhooks](reference/webhooks.md)).
A finished workflow run is kept only when it is a ticket's, is of the default branch, or a proof waits for the repository's runs. A message of a repository the settings do not name becomes no event.
Anything else answers `202 { ignored: true }`. A taken event answers `200 { added, key }`; the same change sent twice adds it once.
The keys match the Linear pull, which reads only what changed since its cursor, so a missed webhook is caught on the next pull. A Linear comment is never read: the webhook asks Linear for issue changes only, and a comment delivery answers `202`. A note the tracker sent before this rule is kept on its ticket and drives nothing.
A new event wakes the controller at once instead of at the next interval.
The server listens on 127.0.0.1, so a webhook reaches it through a tunnel or a reverse proxy.

`POST /api/limiter/turn` with `{ kind, key }` gives a job's GitHub write its turn from the one limiter: `{ go: true }`, or `{ go: false, at, error }` with the next try. `POST /api/limiter/settle` with `{ kind, key, error }` tells the limiter how the write ended (`error` null for a pass). A job's own token, which the engine derives from the API token, opens only these two routes and `POST /api/spillproof/found` with `{ slug, line }`, which a job sends after it made a repository private again because a second Spillproof audit found a leak: the engine raises one alarm for the owner. The guard of an agent session calls them for each `gh` write and each push (`adapters/agent/write-turn.mjs`): a read goes straight to GitHub, a write waits for its turn, and with the engine out of reach it waits and says so. A session with no limiter address has its write refused, and the error names the limiter. The same guard runs the two Spillproof audits around a switch that makes a repository public (`adapters/agent/public-gate.mjs`). A session with no checkout has no guard: its `gh` is the machine's own. The serving engine keeps its address and the job token in `limiter.json` beside its database, readable by its owner only. A job runs in its own process: it gives its agent session `OF_LIMITER_URL` and `OF_LIMITER_TOKEN` from that file, and the guard reads the file at each write, so a restart of the engine is followed. With `limiter.enabled` set to `false` in the config, the turn route answers `{ go: true }` at once unless GitHub's own refusal set a wait, and a session with no limiter address sends its write; a job in a cell (the other Mac or Railway) is told with the job that the switch is off, and its guard does the same, with no wait for a limiter it cannot reach, though a wait the limiter asks for still holds. The other machine's jobs get their address from `limiter.farUrl` in the config, never from `webhooks.publicUrl`: set it to the engine machine's own address on the private network, served (for example with `tailscale serve`) on a port that has no Funnel. A `farUrl` on port 443, 8443 or 10000 is ignored, since those ports can be public. The job token is still required.

`GET /api/window-times` reads the kept rows back: `kind`, `minJobs` (jobs running then, at least), `misses` (a number of ms: only a failed row or one slower than that) and `limit` (the newest rows, 200 by default, at most 1,000); the answer is `{ rows, total, fellBack, answeredBy, reader }`, where `reader` is the state of the reader change in the trial file (`on`, `switched`, `valid`, `override`, `why` in words when it is off, `rests`, `record`, `differedAt`, the newest `switchOffs` and `readings`), or null when the engine holds none; and `answeredBy` counts, for each route read at 4 or more jobs, the reads the reader, the kept copy and the engine answered, and `fellBack` counts, by route, the reads of stats, runs, cells, questions, meters, config, next, lanes, tickets or tickets/{id} that the engine answered at 4 or more jobs since it started (each also raises the alarm `engine:read-fell-back:<route>`). `POST /api/window-times` keeps the times the window measures, because the engine cannot time a wait alone: while its one thread is busy, a request waits before the engine knows of it. The body is `{ rows }`, 1 to 1,000 rows of `{ at, kind, ms, jobs?, ok, what, by? }`: `by` (optional) names the process that answered a read, as the `x-read-by` header of its answer says: `reader`, `kept` or `engine`; `at` the time in milliseconds, `kind` one of `read`, `poll`, `save`, `held`, `draw`, `restart` or `slow` (a read the front answered in over 100 ms, with `why`: `reader-busy`, `reader-building`, `reader-fell-back`, `reader-off` (the reader is switched off and the engine answers), `reader-down` (every reader thread was down and the read waited for one), `not-owner` (the front did not take the token for the owner's, so the engine answered a window read route), `reader-never-up` (no reader thread has come up since the front started), `reader-no-thread` (the reader is on and no thread is up now, so the engine answered), `not-routed` (the route has no reader path), `engine` or `other`; or, with `what` `front-loop` and `why` `front-loop`, one stall of the front's own thread of over 100 ms, `ms` long), `ms` the time measured, `jobs` the jobs running then (the engine adds the number running now when the sender gives none), `ok` false for a failure or a given-up wait, and `what` a method, one space and the route pattern (such as `GET tickets/{id}`) or a page name, never an id, a title or a text. A row with another field, or a `what` that holds an id, a number of six digits or more or any other space, is left out and the good rows of its batch are saved. The answer is `{ saved, leftOut, why }`, where `why` counts the left-out rows by reason, so a sender never splits a batch. A body that is not a list of 1 to 1,000 rows is refused with 400. Each row is one JSON object a line in `state/window-times.jsonl` beside the work database. The front process adds a failed read row (`ok` false, with `by` when an answer began) for each read it answered with a 5xx or that the window gave up before an answer, sent about once a second. The newest 20,000 reads and the newest 5,000 rows of each other kind stay, in the order they came; a failed read or poll (`ok` false) has its own cap of 200, so failures never push real rows out. A line without a numeric `at` and a known `kind`, such as one that uses `ts`, is dropped at the next write. The file is written whole beside itself and renamed over the old one, so a restart in the middle of a write leaves every line valid JSON.
