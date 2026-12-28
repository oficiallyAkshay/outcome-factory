# Tracker adapters

A tracker holds what a ticket **is**: its title, text, parent, blockers and order. The engine holds
what a ticket **does**: its stage, lane, runs, questions and answers. A tracker adapter carries
the first into the engine as events, and carries the engine's stage changes, questions and answers back out
as comments. It never reads a comment as input: a question is answered in the app or in chat, never on the tracker. The one comment it shows is the newest one on a ticket a person parked while in progress (`lastComment`), quoted in the parked-tickets question. It never rewrites a ticket's title or text, except to tick a met Done-when line's checkbox and to write
line keys: a key at the end of each Done-when line of an outcome, and the key of the line a child serves in its title. Before it writes a key it reads the ticket (`read`): a title or text changed in the tracker since the engine's copy is
kept and pulled, never written over.

`local.mjs` is the default: with no tracker set (or `"kind": "local"`), tickets live in the engine's own
database, `create` files `<parent>-<n>` under the parent, and `comment` keeps the text as a finding entry.
A person adds a goal with `outcome-factory goal` or `POST /api/goals`.

`linear.mjs` is the first outside adapter. `github-issues.mjs` (alpha) reads one GitHub repository's issues: only an open issue
labeled `for-of` starts (an unlabeled one is never read), parents are sub-issues and blockers are issue dependencies; its setup page is
[docs/github-issues.md](../../docs/github-issues.md). `jira.mjs` (alpha) reads one Jira Cloud project: statuses map by their
category, parents are the `parent` field and blockers are "Blocks" links; its setup page, with what is untested, is
[docs/jira.md](../../docs/jira.md).

`core.mjs` is the shared tracker core: what every outside tracker does the same way, written once. An adapter keeps
only what is its tracker's own.

## How to write an adapter

Each adapter also exports a `descriptor`, and `index.mjs` lists them: the one place the engine, setup and the fault counts learn a tracker's kind, connector word, key variable and factory. Add your file's descriptor to that list with one line.

1. Make `adapters/tracker/<name>.mjs` with a factory, `<name>(options) -> adapter`. Keep in it only what is your
   tracker's own: sign-in (the key and the team), the status defaults, the poll timing (`pollSeconds`), the API calls,
   and `toTicket` (one tracker item to one engine ticket).
2. Take the rest from `core.mjs`:
   - `limitedClient`: one HTTP door with the rate limit (see Rate limits below). Give it your tracker's header names
     and how its answers say "rate limited" and "error".
   - `pullChanged`: polling from a read position. Give it `page(since, after, ids)` (one page of items changed at or after
     `since`, or of the items `ids` names) and `visit(item, since, mark)` (the item's events, or `null` to leave it out).
     Optional `linked(from)` returns `{ ids, newest }`: items changed in a way the read position cannot see (Linear: an
     issue whose link changed). `wholeEvery(ms, now, key)` says when a pull reads everything: at the first pull, then every `ms`. With a `key` the time of the last whole read is kept in the work database, so a restart inside `ms` does not read everything again (Linear).
   - `statusMap(defaults, config.states)`: your status defaults with the config's overrides layered over them.
     `stageOf(status)` and `intentOf(stage)` translate a tracker status to the engine's words: open, held, closed, cancelled.
     `unmapped(status)` names a status nothing maps; send it as the ticket's `unmapped` field and the engine asks about it once.
   - `ticketRules`: the job, gate and skip rules from labels and titles. `ticketParts` applies them to one item: its
     repository, job, whether it is an outcome head, and the ticket's last fields (kind, intent, stage, refused, unmapped).
     `fileLabels` gives the labels a new ticket is filed with, and `filed` the ticket `create` returns.
   - `writeOnce(write, exists)` and `stableId(key)`: write, then read back, so a retried write is made once.
     `writeOrUpdate(write, exists, update)` does the update instead when the write was already made (Linear's comments).
   - `statusView(map, statuses, alike)` and `fitsOf`: Settings > Statuses. `alike(status, s)` says when a write by a name the
     tracker lacks lands on `s`; a write that two or more statuses fit is an ask, and `pushStages` (given `fits`) writes nothing there.
   - `pushStages`: the push of stage changes, with the per-entry retries and the level check (it compares the
     status now with the one the stage maps to). Give it `moveTo`, `comment`, `statusOf` and `read`. Every status write
     reads the ticket before and after, and stores the read as a ticket event: only a tracker read sets a ticket's
     intent. A status the owner set since the last read is kept. It also writes the intents the engine owes the tracker
     (a gate its outcome closed, a restart, a park, a cancel), queued by `db.setIntent(id, intent, trackerName, why)`.
     Every status write goes through `writeStatus` (`src/status-write.mjs`), which stores a `status` entry (ticket, status,
     cause, time) and then calls the adapter's `moveTo`; a test fails on any other call of `moveTo`. Canceled is written only
     for a person (`cause: 'person'`, with the act it came from in `by`) or a listed close whose comment is posted first
     (`duplicate`, `superseded`, `nothing left`); any other Canceled is not sent and raises one alarm. A ticket the tracker
     already reads as Canceled or Duplicate gets no write and no comment. A stop because a run failed keeps the tracker's status
     and gets one comment with the step and the error. An adapter's `create` that has no database to hand passes none, and nothing is stored.
     Give it `inBacklog(id)` too (true when that read found the tracker's Backlog, `isBacklog`): over Backlog and behind a
     stop sign (src/sign.mjs) it writes nothing but Done, and the write stays owed until the sign is off.
   - `outcomeScope`: the `outcomes` list of a scoped install. Give it `createdOf(id)` (an ISO time) and call `start(db, name, now)`
     at each pull: a top-level ticket made after the first pull is a new outcome and comes in with its tree, with no listing.
3. Config: the user sets the key, the team and only status overrides (`states.in`, `states.out`); everything else has
   your adapter's default. An existing config keeps working unchanged.
4. Declare `stage: 'alpha'` or `'stable'` and a `maintainer`. A stable adapter names its maintainer. There are no
   adapter versions: an adapter ships with the engine.
5. Add one entry to `ADAPTERS` in `tests/tracker-contract.test.mjs`, with a fake of your tracker's API. Every adapter
   passes the same cases: exact fields, the size limit, and the same behaviour tests. The local board skips the
   tracker-only cases (pull, read position, rate limit, push).
6. Keep the adapter at most 250 lines (`MAX_ADAPTER_LINES`; the contract test checks it). Code past that is
   tracker-neutral: move it into `core.mjs`. Linear fits in about 230, GitHub Issues and Jira in about 175.
7. Wire the kind in `src/engine.mjs` and the config schema (`schemas/config.json`, `tracker.kind`).

## The interface


An adapter is a plain object made by a factory: `linear(options) -> adapter`.

| Member | Required | What it does |
|---|---|---|
| `name` | yes (a non-empty string; checked at boot) | The event source, for example `'linear'`. Tickets it makes carry `source: name`. |
| `stage` | yes | `'alpha'` or `'stable'`. |
| `maintainer` | yes | Who keeps the adapter working. A stable adapter names one. |
| `parentJob`, `defaultJob` | yes | The job a parent ticket runs (the outcome review) and the job of any other ticket. |
| `pollSeconds` | no | Seconds between pulls when the config sets no `pullEverySeconds`; 30 when neither is set. |
| `setsPriority` | no | `true` when `create` takes a `priority` and sets it in the same write. Without it the filing door files the ticket and says the priority was not set. |
| `pull()` | yes | Returns new events since the last pull (see below). Must be safe to call again: every event has a stable `key`, and the engine ignores a key it has seen. |
| `attach(ticketId, { name, type, data })` | no | Uploads a file the person added in the app (`POST /api/tickets/:id/attachments`, src/attachments.mjs) to the ticket and returns its address in the tracker. Linear: `fileUpload`, the bytes put at the signed address (`putFile` in core.mjs), then `attachmentCreate`. Without it the file is kept in the engine only; the agent gets it either way. |
| `comment(ticketId, text, key)` | yes | Posts a comment. `key` is a stable id: a repeat with the same key posts once. |
| `limit()`, `probe()` | no | The rate limit's state, and one small call that asks whether it still holds (see Rate limits). |
| `lastComment(ticketId, since)` | no | The newest comment a person wrote on the ticket at or after `since` (ms), the engine's own marked comments left out: `{ text, at }`, or `null`. Shown in the parked-tickets question for a ticket parked by hand (`src/hand-park.mjs`); never read as an answer. Without it, the newest note on the board is shown. |
| `deadline(ticketId, at)` | no | Sets the time (ms) at which the tracker itself marks the ticket late, with no engine running; `null` clears it. The engine sets it on each watched outcome to the time its next look counts as missed (`src/watch.mjs` `sendDeadlines`). Linear: the issue's SLA. |
| `push(db)` | no | Sends what the engine did since the last push (stage changes, questions) back to the tracker. Returns how many entries it sent. |
| `webhook(url, secret)` | no | Registers a webhook with the tracker. `serve` calls it when webhooks are set up. |
| `hook` | no | The webhook door at `/hooks/<name>`: `{ name, signature(headers), event(body, { db, headers, now }) }`. `signature` names the header that carries the body's HMAC; `event` turns one signed body into one event, `null` (ignored) or `{ refuse }` (a replay). |
| `toTicket(item)` | no | Maps one tracker item to an engine ticket. Exported so tests and tools can use it. |
| `create({ title, body, parent, blockers, job, kind, key, repo })` | yes | Files a ticket under an outcome. `kind: 'gate'` files a gate. A filed ticket always starts in To Do, never in Backlog: only the owner parks. `repo` names its repository (Linear: the `repo:<name>` label). |
| `files(ticketId)`, `download(url, max)` | no | The files the ticket holds in the tracker (`files`: `{ url, name }`) and the bytes of one (`download`: `{ data, type }`, at most `max`), read with the tracker's key from its own upload host only. The engine keeps them on the ticket before an agent step (src/ticket-files.mjs); a file it cannot read stops the step. Linear: links to `uploads.linear.app` in the text and attachments. |
| `roles(ticketId)` | no | The roles of a ticket, as a list of names. A ticket with `audit-pick` or `owner-review` sends its findings to the owner as a pick before they are filed. Linear reads them from the role-record link attachments; the local board reads `role:` labels. A read that fails throws. |
| `setRepo(ticketId, repo)` | no | Records the repository the engine took for a ticket (Linear: the `repo:<name>` label, any other `repo:` label removed). |
| `setStream(ticketId, stream)` | no | Records the work stream of an outcome as its `stream:<id>` label, any other `stream:` label removed. `create` takes `stream` too. |
| `block(blocker, blocked)` | no | Makes `blocker` block `blocked`; a repeat changes nothing. |
| `unblock(blocker, blocked)` | no | Removes the block of `blocker` on `blocked`. A closed outcome calls it for each ticket it held. |
| `setTitle(ticketId, title)` | no | Replaces the title. The engine calls it to put a Done-when line's key in a child's title. Without it, the key stays in the engine only. |
| `tick(ticketId, line, text)` | no | Ticks the checkbox of Done-when line `line` (from 1) when it still reads `text`. Nothing else in the text changes. The review calls it once for each met line. |
| `updateBody(ticketId, body)` | no | Replaces the ticket's text (a reused outcome gains new Done-when lines). |
| `moveTo(ticketId, status)` | no | Moves the ticket to a tracker status; `false` when the tracker has none of that name. Only `writeStatus` (`src/status-write.mjs`) calls it. |
| `read(ticketId)` | no | Reads one ticket now, as `toTicket` maps it; `null` when there is none. The push reads a ticket before and after each status write. |
| `statuses()` | no | Every status of the tracker, read now, as `statusView` in `core.mjs` builds it: `{ statuses, writes, asks }` for `GET /api/statuses`. |
| `setStates(states)` | no | Takes new status overrides (`{ in, out }`) at once, with no restart: `PUT /api/statuses` and a config reload call it. |
| `forDb(db)` | no | The same adapter over another database handle (the local board, for a job's fenced handle). |

`tests/tracker-contract.test.mjs` refuses any other member.

A child is `work` or a `gate` (a closing ticket, a round review). The adapter says which from a config rule (a
title pattern or label list, empty by default) and sends `kind` on the ticket. A gate never runs, never holds its
outcome's review, and closes with its outcome. A parent ticket gets the review job by default.

`bin/of.mjs` calls `pull()` before each tick and `push(db)` after it.

### Events from `pull()`

```js
{ key: 'linear:T-1:2026-12-01T00:00:00.000Z', source: 'linear', type: 'ticket.upsert', ticket: 'T-1',
  payload: { id, title, parent, blockers, rank, outcome, job, intent, stage? } }
```

- Put the item's last-change time in the `ticket.upsert` key, so a change makes a new event and a
  repeat makes none.
- Send `intent`: the tracker owns only whether the item is `open` (buildable), `held` (open in a state the
  config does not map: never built), `closed` (done) or `cancelled`. The engine derives the stage from
  the intent and its own runs; the tracker never makes a ticket `running` or `waiting`.
- Send `stage: 'ready'` only for a state mapped to `ready`: it starts a stopped ticket again.
- Send `signed: true` for an outcome (a parent) in the tracker's Backlog, and `signed: false` otherwise: it is a stop sign
  (src/router.mjs `signOf`). Other held states are no sign. The push reads an item's state before each status write and
  writes nothing over Backlog or over a ticket a sign holds, except Done.
- `rank`: higher goes first. Convert the tracker's own order to this.

### Incremental pull

`pullChanged` in `core.mjs` does this. Keep a cursor (the newest change time seen) and ask the tracker only for items changed at or after
it. `pull(db)` receives the work database: store the cursor there with `db.kv`, so a restored or
recreated database never trusts a file beside it (with no database every pull is a full pull). A ticket's change is judged by
its content, not its time: an upsert whose content (all but `seen`) hashes the same as the last one stored writes nothing,
and its event key is that hash, so the overlap at the cursor and a whole read of an unchanged tracker write nothing.

### Rate limits

`limitedClient` in `core.mjs` does this. Read the tracker's rate-limit headers on every answer. Never sleep: a call that would wait fails at
once with a retry time (`error.retryAt`), and the next tick tries again. When the budget is nearly
gone, the retry time is the reset. On a rate-limit answer (HTTP 429 or the tracker's error code), it
is the reset, or a minute when no reset is given. Calls before the retry time fail without going out.
Take `now` as an option so tests need no real clock.

A limit holds only the steps that wait on the tracker, never the machine: the error carries `tracker` (the adapter's name),
and a ready build still starts. Give the client a `probe` (one small call): while limited it goes out at most once a minute,
and an answer lifts the limit at once, so each waiting step goes on before its retry time. `reserve` keeps that many calls for
writes (`isWrite`) while the budget is near its end. `kindOf` names a call's kind; `state()` gives `{ until, okAt, remaining,
reset, low, calls }`, `calls` being the last hour's calls by kind, most first. Expose `limit()` (that state) and `probe()` on the
adapter: the controller names the limit and the top caller on the board, and `/api/stats` gives them as `tracker_limit`.
`keyedClient` adds read keys a pool lends (Linear: `readKey.column`, `poolshark lend <column>`): writes go with the install's
own key, a lent key that is limited is reported with 0 left and the read goes on at once with the next lease, and with no room
in the pool the own key serves the read.

### Stage mapping

Two maps, both configurable:

- `states.in`: a tracker state to an intent (`open`, `held`, `closed`, `cancelled`) or a stage name that stands
  for one (`done` is closed, `stopped` is cancelled, `new` is held; `ready`, `running` and `waiting` are open).
  The lookup is the config's mapping (by name, then by type), then the adapter's defaults (by name, then by the
  tracker's built-in type). Names match whatever their case and spaces, so "Todo" and "To Do" are one state. A
  state nothing maps is held, so it is never built, and the engine records one finding for that state.
- `states.out`: an engine stage (`ready`, `running`, `waiting`, `done`, `stopped`) to a tracker state name.
  `push()` moves the item there; a stage mapped to `null` is not written. Each comment the push writes carries a
  stable id from its entry, so a retried push writes it once.

### Picking the job

A label picks the job: first a label named in `jobLabels`, then a label with the `job:` prefix
(`job:audit` -> `audit`), then `defaultJob`.

### Tests

No real API calls. Give the factory a `fetchImpl` that returns real-shaped responses and headers;
see `tests/linear.test.mjs`.

## Linear options

```json
"tracker": {
  "kind": "linear",
  "team": "TEAM",
  "jobLabels": { "Audit": "audit" },
  "defaultJob": "build",
  "states": {
    "in":  { "completed": "done", "canceled": "cancelled", "On hold": "stopped" },
    "out": { "running": "In Progress", "done": "Done" }
  },
  "pushFrom": "now"
}
```

The API key comes from `LINEAR_API_KEY`. The pull and push cursors are kept in the database; an old `linear-cursor.json` beside it is ignored. `pushFrom: "now"` makes the first push skip history; `"start"` sends all of it.
A team with only Linear's default states needs no `states`: Todo and In Progress are open, Backlog and Triage
are held (a state named Triage is held whatever its type), Done is closed, and Canceled and Duplicate are cancelled.
By type, `unstarted` and `started` are open, `completed` is done, `canceled` and `duplicate` are stopped, and
`backlog` and `triage` are held. `states.out` defaults to `ready -> Todo`, `running -> In Progress`, `done -> Done`
and `stopped -> Canceled`. The engine needs no state of its own: a wait on the owner is an open question, and a
wait on another ticket is a blocked-by link (you may still map `waiting` to a state such as `In Review`). A default
name the team does not use ("Todo" on a team with "To Do") matches by name first, then fits each state of that type
(unstarted, started, completed, canceled, backlog) whose name never holds a ticket: never Triage, and never a state named
blocked, review, waiting or hold. One fit is taken. Two or more are an ask on Settings > Statuses (`GET /api/statuses`):
the engine never guesses, and moves no ticket there until one is picked. With no match the engine records one finding for the team
and state and sends no move; filing approved work then fails rather than land in a state that holds it. A stopped issue sits in Canceled, so moving it back to an open state restarts it.
The first full pull skips canceled issues; later pulls carry them so a cancel reaches the engine.
