# trial

```bash
outcome-factory trial check <change>
outcome-factory trial check --unproved
outcome-factory trial run jobs
outcome-factory trial run changes [--json]
outcome-factory trial run reader [--json]
outcome-factory trial run light-window [--json]
outcome-factory trial run sleep [--json]
outcome-factory trial run watcher
```

Each memory change ships off. The engine keeps one trial record for each change: the version (a hash of the change's own files), the checks run, the mismatches and the result. A change turns on only with a passed record that is still valid. An engine or app update that leaves the change's own files as they were keeps the record valid. An update that touches them runs the quick trial again before the new way takes over, and the old way runs while that trial runs or fails. The engine starts that trial by itself at its start, for the `jobs` and `changes` changes when they are on. When the trial fails, the change stays off until you run its trial again (`trial run jobs` or `trial run changes`). The version is a hash of the files' bytes and their paths inside the engine folder, so it is the same from any root path. A fault after the switch puts the old way back with no restart and raises one alarm. An owner override can turn a change off, never on. The trial runs on a copy of the board and never writes the live one.

`trial run watcher` starts a watcher on a scratch folder and runs 20 jobs, each with a process group and a tagged process that left its group. It ends each job and counts what is still alive. It passes only when nothing is left, one watcher ran and it held under 50 MB. Zero jobs counts as failed. On a pass the guard switches `watcher` on, and only jobs that start after that use the one watcher; a running job keeps its own to its end. The engine runs this trial by itself at its start when no record exists for the watcher's file (none, or one made for an older file), and an owner's off stops it. A failed record of the same file waits for you to run the trial again.


The changes are `jobs`, `watcher`, `changes`, `reader`, `light-window` and `sleep`. An unknown name prints an error and no number.

`trial check <change>` prints `1` only when the change is on, its record is valid and every live reading of the last 24 hours is clean. Else it prints `0`. With no live reading in that time it prints an error and no number.

`trial check --unproved` prints how many changes are on without a valid record.

`trial run jobs` runs one real job of each runbook with the servers named in `adapters.agent.denyServers` left out. It records the memory the engine's processes hold before and after each job. The trial record names each job kind that ran and each tool server that answered. It passes only when every job did its work, no job started a left-out server and at least one other server answered. On a pass the guard switches `jobs` on. It prints the result, the kinds and the servers.

`trial run changes` opens the real API on a copy of the work database, with the `changes` switch forced on there, and a window that holds the full read and applies each stream message. It makes one real change of each kind: a new ticket, a held one, a comment, a closed blocker, a moved parent, a run, a proof, two more tickets and a removed ticket. After each change it compares the window with a full read of every page of `GET /api/tickets`. Each change is one check; each ticket that differs is one mismatch. Zero checks counts as failed. On a pass the guard switches `changes` on. `--json` prints the trial record.

The copy lies in a folder beside the database, and the trial removes it at its end; the next trial removes what a killed one left. Where the disk can share blocks (APFS, Btrfs, XFS), the copy takes almost no room. Elsewhere it needs as much free disk as the database. The copy is never held in memory. When an update makes the engine run this trial at its start, the trial runs in a process of its own at low priority.

With `changes` on, the engine compares the rows it sent with the list they came from, at the first change it sends after a start and then at most once an hour, as the comparison writes every ticket to JSON. The result is a live reading that stays for a day. A difference sends one `board` signal and turns `changes` off by itself, and the old way returns with no restart.

`trial run light-window` serves the real API on a copy of the board with closed tickets and compares the short list (`?closed=short`) with a full read: equal counts, the same tickets in order, equal stage, waits and times, and no text on a closed ticket. `trial run sleep` opens a window's stream, ends it as a hidden window does, and reads again: nothing is read while it sleeps and the board reads the same on waking. A pass switches the change on. Every entry of the trial file (`light-window`, `sleep` too) has `on`, `record`, `override` and `readings`; with the change on, the engine takes a live reading every 10 minutes when the board moved, and one for each short list it serves; the one for `light-window` is a single read of the whole short list, compared with the full rows of the same list; with it off, a short request gets the full list. Clean readings with the same words that come within 5 minutes are one row that counts them (`n`, `from` the first to `at` the newest), except for `reader`; a bad reading is always a row of its own. An owner override `off` stops either one.

Each other command prints the number alone. Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)

`trial run reader` tries the front process (the `reader` change) on a full copy of the live board. It opens the front process on a copy of the work database, with the real API behind it, and replays at least 5,000 changes: a new ticket, a closed and a reopened one, a removed one, a moved parent, a proof that turns red, a wait that ends by the clock, a pause and a changed config. After each change it compares every answer of the front process (tickets, questions, runs, lanes, stats, throughput) with a full read made on the engine at the same change number. Each change is one check; each answer that differs is one mismatch. Zero checks counts as failed. The record gives the highest memory the trial held, its run time, and the time of one pass of the engine's list read before the replay and during it. A made-up board counts for tests in the gate only, at the same size and complexity.

The `reader` pass stays valid when an update changes the files of the front process, and no trial runs at an update: the load test and the replay in the gate, and the live samples, watch it after an update. Once it is on, the helper thread of the front process takes a live sample at most once a minute, and only when the board changed since the last one. It applies the stream's messages to a held board as a window does, and compares that board with a full read made on a fresh connection with nothing kept. A reading is good when no row differs and the held board was at most 2 seconds behind the engine's board. Clean readings add up one by one: 50 clean readings in a row count as 50. A bad reading raises one alarm and stops the kept ticket list only: the engine answers that list until the next reads are kept again, and every other route (questions, config, stats, runs, lanes, next) keeps its answers from the reader. The front process is not restarted and the change stays on. The front process always holds the port: with the change off, or with no record, it still runs.

The trial stays out of the way. It runs in a process of its own at low priority for the processor and the disk. One trial runs at a time; a second is refused while one runs. It waits, and pauses between changes, while the engine holds back new jobs for heat or load. It uses at most 1 GB of memory, plus the size of the board file over 512 MB (at most 3 GB in all) and stops with a clear message above that; a stopped trial is not a pass. It checks for free disk space before it copies the board, deletes its copy at its end, and the engine deletes a copy a crash left at its next start.

The `reader` change is on from the first start, with no trial: its record says `trusted`, and the live samples watch it. The engine runs the `reader` trial by itself at its start only after a difference turned the reader off, or after a trial that found one; a failed record waits a day. A trial that cannot run (a copy that fails, a lock) leaves a failed record that names the cause and one false reading, for `reader` and `light-window` alike, and the next start tries again. On a pass the `reader` switch turns on.
