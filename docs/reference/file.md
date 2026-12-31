# file

```bash
outcome-factory file <plan file> [--json] [--allow-off]
```

Files a whole outcome from one filing plan, in one command. The command sends the plan to the serving engine
(`POST /api/filing`, see the [API](../api.md)) and prints the receipt. `-` reads the plan from stdin. `--json` prints the answer as it came.

The plan is JSON:

```json
{
  "key": "waits-visible",
  "outcome": {
    "title": "Parent: you see why a ticket is not running",
    "goal": "You see why a ticket is not running without opening it.",
    "lines": [{ "title": "Waits are visible", "detail": "A ticket held by a blocker shows what it waits on." }]
  },
  "tickets": [
    { "key": "wire", "title": "Draw the wait wire", "body": "Today a blocked ticket looks like any queued one.",
      "done": ["A blocked ticket shows what it waits on, with a test that fails without the change."], "repo": "app", "line": 1 }
  ],
  "fates": [{ "outcome": "OF-12", "fate": "keep" }]
}
```

- The engine checks the plan first, as it would be filed: every line has a ticket, every ticket serves one line and has one
  repository the engine runs, the outcome is in a work stream, every blocker exists, and every fate is `keep`, `blocks` or `waits`
  and names an open outcome; another open outcome of the work stream that the plan names no fate for is kept, and the receipt
  says so. A ticket that waits on a ticket of another outcome is a fault that names the
  outcome link to use; with the fix outcome (`filing.alarms.under`) at an end, the fault says to put the ticket in the outcome that needs it, and a `blocks` or `waits` fate on that outcome is a fault. A plan that fails writes nothing; the command prints each fault and exits 1.
- A session's plan also has its new proofs checked. A review's plan, a build's plan and a proof already on a line are not.
  - A proof with a `window` is a fault, unless it is `watchOnly`. Use one number against a limit, or a number that climbs and falls to 0 at a fault.
  - When no other fault stands, the engine reads each new proof that code can read, once, before it writes. The reads run together, for at most 60 seconds, and store nothing. A command source runs its command.
  - A proof that cannot be read is a fault that names the line and the reason. When a ticket still has to build the source, make the command end with an error that says `only <n> of <m> <things> have <run> yet`.
  - A note, not a fault: a proof that waits with that sentence; a read that failed for a reason that is not the plan's (time limit, network, rate limit, server error, another machine, a source this engine has no reader for); a value that already meets the target.
  - A command that prints JSON (`field:` selector, number target) with no `items` gets a note: name the rows, so the panel shows which ones failed.
  - The same plan sent again after it was filed reads nothing.
- A ticket that waits on an outcome its own outcome already waits for is a fault: remove the blocker from the ticket.
- `outcome.sections` is a list of `{ "title", "text" }` (such as `Rulings` and `Looked up`). Each is written whole after the Done when
  list and before `Other outcomes`; a title of `Done when` or `Other outcomes` is a fault. A field of the plan that the command does not know is a fault that names it, and nothing is filed.
- Every line of a new outcome gives a typed proof in `outcome.proofs`, or a short reason in `outcome.reasons` (`{ "line": <its number>, "reason": "<one sentence>" }`) why merged code alone shows it. A line with neither is refused, and the fault names the line and both ways to fix it. The receipt lists each line filed with a reason, one `reason` row each. See [filing](../filing.md).
- A line that merged code alone cannot prove gets a typed proof in `outcome.proofs`, one `{ "line": <its number>, "proof": {...} }`
  each; nothing in the line's text is read as a proof. The engine writes it on the line through its one proof writer. One check-in meets
  it by default, and a window gives its reason. A proof with a missing field, a source whose fields are not filled, a `readOn`
  machine that is not `engine Mac` and not in `filing.machines` or a window with no reason is refused with its fault. See [filing](../filing.md).
- A ticket of the plan may carry `"role": "main-repair"` (the only role a plan ticket may take). The engine then reads it as the repair of a red main: the red main record names it and files no second repair ticket.
- A ticket of the plan may carry `"priority"`: `urgent`, `high`, `medium` or `low`. It is set in the write that makes the ticket. Any other value is a fault that names the four, and nothing is filed. A tracker with no priority of its own files the ticket, and the receipt line says `priority <value> not set`. Run the same plan again and a priority changed since stays.
- A plan with `"into": "<outcome id>"` in place of `outcome` adds its tickets to that open outcome, in the outcome's own team, with no
  new outcome and no fates.
- A plan that passes is filed whole: the outcome, each ticket on its line in blocker order, and the fates. A new outcome with
  no parent goes in the tracker team that holds most of its work stream's open outcomes (its closed ones when none is open, the first team of the settings when the
  stream has none yet), and its tickets go with it; `outcome.parent` keeps the parent's team.
- A plan whose work stream (`outcome.stream`, or the stream of `into`) is off is refused with nothing written; the fault names the live
  work streams. `--allow-off` (or `"allowOff": true` in the plan) files there on purpose.
- While no engine serves (a restart), the command says so in one line, waits and sends again, for at most 5 minutes. The plan's `key`
  makes the second send safe.
- The same plan sent again files nothing twice. When the tracker fails part way, the receipt shows what is done and what is
  not; send the same plan again to finish it, with no copy.

The receipt has one row for each part of the plan, as done or not done, with each ticket's id and the outcome's team, then what the first ticket waits on:

```text
done  outcome OF-40  team OF  Parent: you see why a ticket is not running
done  ticket OF-41  line 1  app  Draw the wait wire
done  fate OF-12 keep
first ticket OF-41 waits on nothing
```

A build on a cell with no command gives the same plan in its RESULT line as `"filing"` and the engine files it ([filing](../filing.md)).

A build that the engine runs is refused, unless its ticket's Done when says that it files tickets or it is an audit: nothing is filed, and the review of the outcome files what is missing.

Needs a serving engine (`outcome-factory serve`). See [filing](../filing.md) for how to write the outcome and its tickets.

Back to the [README](../../README.md) · [all commands](./)
