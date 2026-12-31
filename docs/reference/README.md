# Commands

One page per command of the `outcome-factory` CLI.

| Command | What it does |
| --- | --- |
| [init](init.md) | Writes a starting config folder: the config file, runbooks, a workflow, copied from `template/`. The board is local unless Linear is asked for. |
| [goal](goal.md) | Types a goal onto the local board. It becomes a ticket that runs the outcome review. |
| [file](file.md) | Files a whole outcome from one filing plan through the engine's door, and prints the receipt. |
| [open-stream](open-stream.md) | Opens a work stream for a new repository: seeds it, protects it, clones it, makes the tracker labels, and adds it and its lane to the config. |
| [install](install.md) | Sets up a config repository you already have: clones it (or uses the folder), checks each link and tool it needs, writes the service file, then runs `doctor`. |
| [doctor](doctor.md) | Checks the config, the links and the tools, one line each. |
| [tick](tick.md) | Pulls the tracker once, starts the work that is ready, and waits for it to settle. |
| [serve](serve.md) | Starts the API on 127.0.0.1 (port from the config, 7420 by default) and the controller loop. |
| [pause](pause.md) | `pause --why "<text>"` stops new job starts and records who and why; `resume` lifts it. |
| [resume](resume.md) | Lifts the pause that `pause` set. |
| [status](status.md) | Prints the ticket count by stage and what would start next. |
| [burst](burst.md) | `burst stop` closes the open burst and stops every Railway cell at once: the owner's off switch. `burst start` starts a stopped burst again. |
| [phone](phone.md) | `phone on` opens the engine's page and API on an https address only your own Tailscale network reaches; `phone off` closes it; `phone status` says who can reach it and whether anything makes it public. |
| [service](service.md) | Manages the background service: launchd on macOS, systemd on Linux. |
| [schema](schema.md) | Checks each file against the JSON schemas in `schemas/`. |
| [runbook](runbook.md) | Checks that every named step, wait, runbook and filed blocker exists and that there are no cycles. |
| [workflow](workflow.md) | A dry run of a workflow: prints its tree and the tickets it would file, with the parameters filled in. |
| [lanes](lanes.md) | Lists the lanes with their mode, slots and what each one takes. |
| [memory](memory.md) | Prints the resident memory of serve, the app, its web view and each job's wrapper, agent and tool servers, by part. |
| [trial](trial.md) | Prints `1` when a memory change is on with a valid trial record and clean live readings, else `0`; `--unproved` counts the changes on without a valid record. |
| [lane](lane.md) | Sets one lane's mode in the config. |
| [slots](slots.md) | Sets one slot count (total, other Mac, Railway) with a change record, and checks the counts. |
| [slots holds](holds.md) | Lists the tickets that may not go to every machine, with each reason, and lets go of those with a given text in it. |
| [start-checks](start-check.md) | Prints how many of the newest job starts in a row had a passing start check, and sets the optional check that must pass on a machine before a job starts there. |
| [restart](restart.md) | Sends a stopped ticket back to ready. |
| [place](place.md) | Places each waiting run of a ticket anew, with no refusal remembered. |
| [answer](answer.md) | Sends the owner's answer to a ticket's open question, as he said it in a session. |
| [report](report.md) | Writes the done report of one closed outcome again; lists and backfills the closed outcomes with no report. |
| [instructions](instructions.md) | `instructions check` prints how many lines the agents of the last 24 hours lacked of the shipped and the local instructions; `0` is clean. |
| [alarms](alarms.md) | Prints one number for an alarm check: what the alarm pass left undone, refused calls asked again, or alarms not told. |
| [faults](faults.md) | Prints one number: how many fault records, fix tickets and events lack their type or evidence. |
| [questions](questions.md) | Prints one number: how often one cause raised more than one question. |
| [chats](chats.md) | Checks of the one chat of every object with a contract; each prints no number and exits 1 until its own ticket fills it in. |
| [releases](releases.md) | Prints one number: the failed gate runs of main with no right culprit answer. |
| [stops](stops.md) | Prints one number: with `--repeats`, how often a ticket started again with nothing changed; with `--unsaved`, the stops whose work is not known to be kept, plus 1 when the daily test stop has not saved whole; with `--no-cause`, the stops that name no cause. |
| [proof](proof.md) | Checks every proof of every open outcome and prints one line for each fault, with the fault count last; `proof agent-reads` counts the agent's reads of proofs; `proof presses` counts the presses of Check now. |
| [learn](learn.md) | Runs one learning pass now: reads the runs finished since the last pass and proposes lessons. |
| [screen](screen.md) | Names each commit of a repository that holds a private word, before the repository goes public. |
| [browser](browser.md) | Prints the worker browser's debugging address, or why a session may not attach. |
| [claude](claude.md) | Finds Claude Code and checks that it is signed in, on any setup; `claude login` signs in, `--check` proves it with one real call. |
| [webhooks](webhooks.md) | Registers the Linear and GitHub webhooks that make the tracker pull a slow fallback. |
| [releases](releases.md) | Prints one number: the engine changes that passed the gate on main and no release holds yet. |
| [files](files.md) | Shows the stored files beside the work database; `files empty` drops their second copy from the database, `files keep` puts it back, `files shrink` returns the freed space to the disk. |
| [test-engine](test-engine.md) | Starts an engine on a new empty board with a test reply agent, and prints its address, for the chat case runs. |
| [update](update.md) | Checks for a newer release and installs it; `version` prints the installed one. |

Also: [config repositories](config-repos.md), the private rules and skills every machine keeps current. [What the engine does with tickets](ticket-engine.md), from the filing door to the fix tickets.

Back to the [README](../../README.md)
