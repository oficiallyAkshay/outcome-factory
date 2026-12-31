# What the engine does with tickets

This page is for a person or a session that needs to know what happens around the filing door. To write and file a plan, read
[Filing tickets](../filing.md).

## Who may file

| Who | How |
|---|---|
| A session | `outcome-factory file <plan file>`. A direct tracker write of a new outcome, or of a new ticket under one, is refused by a hook the engine installs in each repository (`src/filing-hook.mjs`). An edit of an existing ticket is not refused, but a link between tickets of two outcomes is. |
| A build whose Done when says it files tickets, or an audit | The same command. On a cell with no command it gives the plan as `"filing"` in its RESULT line, and the engine checks and files it once for each run. |
| Any other build | Nothing. It names what is left in its result, and the review of the outcome files the fewest tickets that cover it. |
| A review | Its own plan (`schemas/plan.json`): one ticket for each root cause. Two tickets on one line in one repository need a reason. A ticket equal to one that closed says what is different this time. |
| The engine | The fix tickets below, each with the `engine` role. They never fill an empty line in the filing check. |

Every ticket on the board is a ticket of the connected tracker. The engine files an open board ticket the tracker lacks there once,
then closes the board copy.

## When a ticket ends

- A ticket that changes code ends when its work merges. Nothing holds it open: no watch, no deploy, no missing number. A done ticket never opens again.
- A check of a live page, or of a number over time, belongs to the line's proof. When a ticket under a line closes, the engine reads that proof once at once, and then on its clock.
- An order that comes after the merge is a new ticket that names the old one.
- An edit of the text, or an owner comment, reaches a build that is running before it ends.

## Fix tickets the engine files

| It files | When | How many |
|---|---|---|
| What the outcome review finds missing | A line's tickets are all closed and one left a part open, or its proof is not met: at once. Its proof still gives no number: 10 minutes after the last ticket closed. The review then checks that the number can arrive, and files only what is missing | The fewest tickets that cover it. At most 3 looks for the same finished tickets |
| A fix for an unread proof | Every ticket under the line is closed, and 6 reads in a row fail for one cause (one day of them for a daily proof). The waiting sentence `only <n> of <m> ... yet` is no failure while its number rises | One for each cause. After two finished fixes for one line and cause, one redesign ticket |
| A fix for a missed target | The why step finds work missing that no open ticket of the outcome covers | One for each miss. An open ticket that covers the cause takes the line too |
| An engine fault that stopped a step | At once, under the outcome of the ticket that broke, in the repository of `filing.alarms.repo` | One for each outcome |
| A recurring alarm | See [alarms](alarms.md) | One for each cause |
| A repair of a red main | The newest required check on main is red and no repair is open. A hand-filed repair carries `"role": "main-repair"`, so the engine files no second one | One. Its first paragraph is the answer of `culprit.yml` when the repository has it ([releases](releases.md)). A red main holds no merge |

The outcome `filing.alarms.under` holds small fixes and never takes an outcome link. A ticket under it that must wait across outcomes moves to the other outcome.

## Audits

A round holds one open fix outcome for each audit: a second plan of that audit joins it, and a line that says what an open line says is not added again.

Every audit round and audit ticket carries one shape, from `src/audit-shape.mjs`:

> Audit shape: find faults, rank them, and file the fixes grouped by root cause, with a typed proof on every Done-when line, or a short reason when merged code alone settles it. The owner gets no pick of findings. Ask the owner only about money, client data or secrets, a new name or look, a release, or a step only he can do. A rerun adds to its own earlier fix outcome and never files a second one for the same causes. A rerun names the line each fix serves by its key, and a fix on another line is refused. Before you file, read the open tickets of this repository and those finished since this audit started. Read the substance of each ticket, not only its title. Do not file a finding that a ticket already covers: name that ticket in your result. Group what is left by root cause: one ticket for each root cause, and one ticket for the small leftovers. File once, at the end, into the open fix outcome of this audit when it has one.

`Owner review: yes` on a schedule makes the audit file nothing and give the owner its ranked findings. With `no`, or no line, the audit files its fixes itself. `outcome-factory proof shape` finds audit tickets with another shape ([proof](proof.md)).

## Opening a work stream

A work stream for a new repository opens with one command, and nothing is copied by hand:

```bash
outcome-factory open-stream <name>
```

The command reads the GitHub owner, the clone folder, the tracker team and the remote-cell list from the config, so it asks for the name alone. In this order, each step reading what is there first:

1. **Repository.** It makes `<owner>/<name>` private when it does not exist ([open-stream](open-stream.md) takes `--public`).
2. **Clone.** It clones the repository next to the others in `adapters.repos`.
3. **Seed.** It adds each file of `seed/` the repository lacks (a rules file, an ignore list and a `gate` check) and pushes them to the default branch. A file already there is never replaced.
4. **Protection.** It makes the default branch require the `gate` check. A branch with its own rules keeps them and gains `gate`.
5. **Labels.** It makes `repo:<name>` and `stream:<id>` in the tracker's first team.
6. **Config.** It adds the repository to `adapters.repos`, a lane for the stream and, while the remote command reads a list, the repository to `adapters.agent.remoteSlots.repos`. It keeps the old file beside the new one as `<config>.before-<name>`. The running engine takes the change at its next config read.

It prints one row for each step, then one `todo` line for each thing a person or another repository must still do. The job service's repository list is one while the remote command reads a list (any command but this package's `cell/client.mjs`): it is in the job service's own repository, and until the name is there, every remote job of the stream is refused. A second run prints `already` for every step and changes nothing.

Then file the stream's first outcome with a [filing plan](../filing.md); its tickets name the repository in `repo`.

Back to the [README](../../README.md) · [all commands](./)
