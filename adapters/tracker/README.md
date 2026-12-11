# Tracker adapters

A tracker holds what a ticket **is**: its title, text, parent, blockers and order. The engine holds
what a ticket **does**: its stage, lane, runs, questions and answers. A tracker adapter carries
the first into the engine as events, and carries the engine's stage changes and questions back out
as comments. It never rewrites a ticket's title or text, except to tick a met Done-when line's checkbox and to write
line keys: a key at the end of each Done-when line of an outcome, and the key of the line a child serves in its title.

`local.mjs` is the default: with no tracker set (or `"kind": "local"`), tickets live in the engine's own
database, `create` files `<parent>-<n>` under the parent, and `comment` keeps the text as a finding entry.
A person adds a goal with `outcome-factory goal` or `POST /api/goals`.

`linear.mjs` is the first outside adapter. A GitHub Issues or Jira adapter follows the same shape.

`core.mjs` is the shared tracker core: what every outside tracker does the same way, written once. An adapter keeps
only what is its tracker's own.

## How to write an adapter

1. Make `adapters/tracker/<name>.mjs` with a factory, `<name>(options) -> adapter`. Keep in it only what is your
   tracker's own: sign-in (the key and the team), the status defaults, the poll timing (`pollSeconds`), the API calls,
   and `toTicket` (one tracker item to one engine ticket).
2. Take the rest from `core.mjs`:
   - `limitedClient`: one HTTP door with the rate limit (see Rate limits below). Give it your tracker's header names
     and how its answers say "rate limited" and "error".
   - `pullChanged`: polling from a read position. Give it `page(since, after, ids)` (one page of items changed at or after
     `since`, or of the items `ids` names) and `visit(item, since, mark)` (the item's events, or `null` to leave it out).
     Optional `linked(from)` returns `{ ids, newest }`: items changed in a way the read position cannot see (Linear: an
     issue whose link changed). `wholeEvery(ms)` says when a pull reads everything: at start, then every `ms`.
   - `statusMap(defaults, config.states)`: your status defaults with the config's overrides layered over them.
     `stageOf(status)` and `intentOf(stage)` translate a tracker status to the engine's words: open, held, closed, cancelled.
   - `ticketRules`: the job, gate and skip rules from labels and titles.
   - `writeOnce(write, exists)` and `stableId(key)`: write, then read back, so a retried write is made once.
   - `pushStages`: the push of stage changes, with the per-entry retries and the level check (it compares the
     status now with the one the stage maps to). Give it `moveTo`, `comment` and `statusOf`.
   - `outcomeScope`: the `outcomes` list of a scoped install.
3. Config: the user sets the key, the team and only status overrides (`states.in`, `states.out`); everything else has
   your adapter's default. An existing config keeps working unchanged.
4. Declare `stage: 'alpha'` or `'stable'` and a `maintainer`. A stable adapter names its maintainer. There are no
   adapter versions: an adapter ships with the engine.
5. Add one entry to `ADAPTERS` in `tests/tracker-contract.test.mjs`, with a fake of your tracker's API. Every adapter
   passes the same cases: exact fields, the size limit, and the same behaviour tests. The local board skips the
   tracker-only cases (pull, read position, rate limit, push).
6. Keep the adapter at most 250 lines (`MAX_ADAPTER_LINES`; the contract test checks it). Code past that is
   tracker-neutral: move it into `core.mjs`. Linear fits in about 240.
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
| `pull()` | yes | Returns new events since the last pull (see below). Must be safe to call again: every event has a stable `key`, and the engine ignores a key it has seen. |
| `comment(ticketId, text, key)` | yes | Posts a comment. `key` is a stable id: a repeat with the same key posts once. |
| `push(db)` | no | Sends what the engine did since the last push (stage changes, questions) back to the tracker. Returns how many entries it sent. |
| `webhook(url, secret)` | no | Registers a webhook with the tracker. `serve` calls it when webhooks are set up. |
| `hook` | no | The webhook door at `/hooks/<name>`: `{ name, signature(headers), event(body, { db, headers, now }) }`. `signature` names the header that carries the body's HMAC; `event` turns one signed body into one event, `null` (ignored) or `{ refuse }` (a replay). |
| `owners()` | no | The author ids whose comments may answer a question or instruct a run (the account of the API key, and the configured commenters). A comment event carries `payload.author`; the intake marks a comment from any other author `untrusted`, and the engine keeps it as a note. An adapter with no `owners` (the local board) is trusted. |
| `toTicket(item)` | no | Maps one tracker item to an engine ticket. Exported so tests and tools can use it. |
| `create({ title, body, parent, blockers, job, kind, key, backlog, repo })` | yes | Files a ticket under an outcome. `kind: 'gate'` files a gate. `backlog: true` files it in the Backlog state (a tracker with none refuses: the ticket would start). `repo` names its repository (Linear: the `repo:<name>` label). |
| `roles(ticketId)` | no | The roles of a ticket, as a list of names. A ticket with `audit-pick` or `owner-review` sends its findings to the owner as a pick before they are filed. Linear reads them from the role-record link attachments; the local board reads `role:` labels. A read that fails throws. |
| `setRepo(ticketId, repo)` | no | Records the repository the engine took for a ticket (Linear: the `repo:<name>` label, any other `repo:` label removed). |
| `block(blocker, blocked)` | no | Makes `blocker` block `blocked`; a repeat changes nothing. |
| `unblock(blocker, blocked)` | no | Removes the block of `blocker` on `blocked`. A closed outcome calls it for each ticket it held. |
| `setTitle(ticketId, title)` | no | Replaces the title. The engine calls it to put a Done-when line's key in a child's title. Without it, the key stays in the engine only. |
| `tick(ticketId, line, text)` | no | Ticks the checkbox of Done-when line `line` (from 1) when it still reads `text`. Nothing else in the text changes. The review calls it once for each met line. |
| `updateBody(ticketId, body)` | no | Replaces the ticket's text (a reused outcome gains new Done-when lines). |
| `moveTo(ticketId, status)` | no | Moves the ticket to a tracker status; `false` when the tracker has none of that name. |
| `include(outcomeIds)` | no | Adds outcomes to a scoped install's `outcomes` at once, with no restart. |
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
{ key: 'linear:comment:<id>', source: 'linear', type: 'note', ticket: 'T-1', payload: { text } }
```

- Put the item's last-change time in the `ticket.upsert` key, so a change makes a new event and a
  repeat makes none.
- Send `intent`: the tracker owns only whether the item is `open` (buildable), `held` (open in a state the
  config does not map: never built), `closed` (done) or `cancelled`. The engine derives the stage from
  the intent and its own runs; the tracker never makes a ticket `running` or `waiting`.
- Send `stage: 'ready'` only for a state mapped to `ready`: it starts a stopped ticket again.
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

### Stage mapping

Two maps, both configurable:

- `states.in`: a tracker state (by name first, then by type) to an intent (`open`, `held`, `closed`,
  `cancelled`) or a stage name that stands for one (`done` is closed, `stopped` is cancelled, `new` is
  held; `ready`, `running` and `waiting` are open). A state not listed is held, so it is never built.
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
Defaults for `states.in` are `unstarted -> open`, `started -> open`, `completed -> done`, `canceled -> stopped`
and `duplicate -> stopped`: backlog and triage states are held. `states.out` defaults to `ready -> Todo`,
`running -> In Progress`, `done -> Done` and `stopped -> Canceled`; map `waiting` to a state your team has (such as
`In Review`). A default name the team does not use falls back to the team's state of that type
(unstarted, started, completed, canceled); with no match the engine records one finding for the team and state
and sends no move. A stopped issue sits in Canceled, so moving it back to an open state restarts it.
The first full pull skips canceled issues; later pulls carry them so a cancel reaches the engine.
