# stops

```bash
outcome-factory stops --repeats [--hours <n>] [--config <file>]
```

`stops --repeats` prints one number: how often a ticket started its job again with nothing changed since its last run ended. The goal is 0. It reads the database and changes nothing. `--hours` is the window (default 24).

The number adds five parts. Each part is computed again from the stored runs, entries and tickets.

| Part | Adds |
| --- | --- |
| Starts with no rule | Each run started in the window that records no rule that allowed it. |
| Rules not borne out | Each run that names one of `a` to `f` that the stored facts do not show. |
| Loops | Each ticket started more than 3 times in one hour, with the same record at the end of each of those runs. |
| Overdue starts | Each ticket for which a cause cleared more than 1 hour ago, that the start plan would place now, and that has not started. |
| No run | 1 when no run started in the window. |

Proof checks, watcher looks, reports and filing runs run on their own clocks. They are not judged or counted.

## The restart rule

A ticket starts the same job again only when something changed since its last run ended. Each run keeps a record of its inputs when it ends. The inputs are the ticket's title, text, labels, repository, parent, each blocker and child with its stage, the Done-when lines and their states, the pull request events, the owner's answers, instructions and notes, the time it was reopened, and the job's runbook. A line the engine or an agent wrote is never an input, and neither are the main head, the engine version, ranks or times. The engine's own later writes to the ticket (a comment, a label, a blocker, a filed child) move the record with them.

The start writes which rule allowed it:

| Rule | Meaning |
| --- | --- |
| `first` | No earlier run of the job, or the last run has no record. |
| `new job` | An earlier run was of another job. |
| `a` | The inputs differ: a person or an outside event changed them. |
| `b` | What the run waited for ended: a ticket it waited on closed after the run ended. |
| `c` | What stopped the run cleared: a holder of its slots ended, the slot count rose, a person's order change moved it into the running set, heat ended, or a hold is gone. A run that ended by a restart, a crash, a time limit or an unreachable machine clears at once. |
| `d`, `e` | A retry time or a new engine release came. Both resume the waiting run under its own id. |
| `f` | The owner answered, chose Try again, restarted or reopened the ticket. |

A start with none of these is refused. The card reads `held: nothing changed since its last run ended (<cause>)`. The engine files one fix ticket for it, and raises one alarm when it cannot. It does this once for each ticket and each unchanged record, and only when the start plan placed the ticket.
