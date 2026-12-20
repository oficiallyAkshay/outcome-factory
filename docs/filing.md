# Filing tickets

How to file work by hand, or from an agent session, so the engine picks it up and runs it without asking anything.

From a session, file the whole outcome in one step: write a filing plan and run `outcome-factory file <plan file>` ([file](reference/file.md)).
The engine checks it before any write, files every ticket on its line and prints a receipt. The steps below are the same rules by hand.

## Outcome

Title it `Parent: <what is true when it is done>`. The body is the goal in one or two sentences, then the lines:

<!-- example:outcome -->
```markdown
You see why a ticket is not running without opening it.

## Done when

- [ ] Waits are visible
      A ticket held by a blocker shows what it waits on.
- [ ] Questions are named
      A ticket waiting on you shows its question.
```

- Each line is a short title (2 to 5 words) with the full sentence indented under it.
- Every line has at least one ticket you file. A ticket the engine writes itself (`Make this true: ...`) does not count.
  An outcome with a line that no ticket of yours serves starts nothing: no review and no build. It reads "Not fully filed"
  and names those lines. The engine never writes an outcome's first tickets: the session that shapes it files them.
- Check a draft before anyone reviews it: `node scripts/check-filing.mjs --draft <file>` (`-` reads stdin). For each `repo:`
  label the draft names, the check asks the running engine and names a label the team lacks, a repository with no key in
  `adapters.repos` and one in no work stream's values. It also names a Proof row with no window, and a Proof row whose source
  names no producer. A `Team: <key>` row picks
  the team; with none, it is the tracker's first team.
- A Proof row's source says what produces its evidence: the ticket that must produce it, by its id, with that duty in its own
  Done-when, or a source the engine reads itself (a pull request, CI, a metric, a page, or a file or command on a named machine,
  such as "free space in the run log on the dev Mac"). The engine refuses a row nothing produces, such as "the report on this
  outcome" with no ticket named to post it.
- A fate for every other open outcome in its work stream, one row each under an `## Other outcomes` heading: `- OSS-12: keep`,
  `- OSS-13: fold in`, `- OSS-14: replace` or `- OSS-15: cancel`. One row `- every other: keep` covers the rest. The check names
  each open outcome left out; it never judges whether two outcomes mean the same thing. A fold-in moves the folded outcome's
  tickets, done or open, under the new outcome, each on a line (a fold-in row may also name tickets: `- OSS-13: fold in OSS-20`).
  A replaced or cancelled outcome is closed by the filing.
- One `repo:` label for each repository its tickets use. The labels pick its work stream: the one whose repositories hold
  them all. With none, or with labels that span work streams, it goes to the catch-all work stream, where nothing starts.
- A parent in a work stream. The engine cannot stop a ticket written straight into the tracker without one; it names it in an
  alarm half an hour later, because nothing would ever run it.

## Ticket

Set the outcome as its parent. Give it exactly one `repo:<key>` label, a key from `adapters.repos` in the config.

<!-- example:ticket -->
```markdown
Today a blocked ticket looks like any queued one.

## Change

Draw a wire from the blocker to the waiting ticket.

## Done when

- A blocked ticket shows what it waits on, with a test that fails without the change.
```

- One ticket, one repository, one outcome line. Split anything else.
- Order is a "blocked by" link, never a sentence in the text. Two tickets that touch the same code are linked.
- A link joins two tickets of one outcome, or two outcomes. A link between tickets of two outcomes is refused: the check, the one ticket door (`outcome-factory file`), the save
  hook, the engine's own filing and `PUT /api/tickets/:id/blockers` each name the outcome link to use in its place. The engine's
  own filing still files the ticket and puts that outcome link on. A link that would make outcomes wait in a loop is refused.
- File it in the To Do status so it starts. Backlog parks it.
- In this repository a Claude Code hook (`.claude/settings.json`) checks a session's tracker save of a new ticket under an
  outcome: one `repo:` label, the state Todo or In Progress, and its line's key in the title, such as `[waits-are-visible]`.
  A save that misses one is not saved, and the hook names the field.
- A work ticket that reaches the engine with no repository is parked: it starts no run until it has one.
- Before filing, look for an open ticket that already does the work.

## After filing

1. Tie each ticket to its line (1 is the first). The tracker cannot hold this; the engine does:
   `PUT /api/tickets/<id>/line` with `{"line": 1}`.
2. A new top-level outcome needs no listing: the engine reads it on its next pull. Give it a `stream:<work stream id>` label to
   put it in that stream instead of the one its `repo:` label picks. With neither, the engine asks which stream runs it.
3. Check: `node scripts/check-filing.mjs <outcome id>`. It prints what the engine's check returns (`GET /api/filing/check/<id>`):
   a line with no ticket, a ticket with no line or two, a ticket with no `repo:` label or two, a repository with no key in the
   config or no label on the team, and a ticket that cannot run (in no work stream, or in Backlog or another state the engine
   never runs), an open outcome in its work stream with no fate, a folded-in ticket not under it on a line, a replaced or
   cancelled outcome still open, and a link to a ticket under another outcome (the fault names the outcome link). A blocker or a stop sign is no fault. A work stream that is off is a note, not a fault. Fix every fault line.
   Never report the work filed until it passes. `--board` checks the whole board: every open outcome with tickets, and every
   open work ticket outside one.

## Fix tickets the engine files

The engine files some fix tickets by itself: an engine fault that stopped a step, a proof reading that failed, late proof lines
with no reading, and the owner's Fix it on a watch finding. Each kind is one entry of the fix index in `src/fixes.mjs`: what files
it, its title and text, the ticket it goes under, the line it serves and the causes it fixes. One writer builds every one of them
and files it through the ticket door (`fileChild`). While a fix ticket for the same cause is open, a new finding joins it and files
no copy. To add a fix kind, add an entry to the index.
