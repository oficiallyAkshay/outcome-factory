# trial

```bash
outcome-factory trial check <change>
outcome-factory trial check --unproved
outcome-factory trial run jobs
outcome-factory trial run changes [--json]
outcome-factory trial run light-window [--json]
outcome-factory trial run sleep [--json]
outcome-factory trial run watcher
```

Each memory change ships off. The engine keeps one trial record for each change: the version (a hash of the change's own files), the checks run, the mismatches and the result. A change turns on only with a passed record that is still valid. An engine or app update that leaves the change's own files as they were keeps the record valid. An update that touches them runs the quick trial again before the new way takes over, and the old way runs while that trial runs or fails. The engine starts that trial by itself at its start, for the `jobs` and `changes` changes when they are on. When the trial fails, the change stays off until you run its trial again (`trial run jobs` or `trial run changes`). The version is a hash of the files' bytes and their paths inside the engine folder, so it is the same from any root path. A fault after the switch puts the old way back with no restart and raises one alarm. An owner override can turn a change off, never on. The trial runs on a copy of the board and never writes the live one.

`trial run watcher` starts a watcher on a scratch folder and runs 20 jobs, each with a process group and a tagged process that left its group. It ends each job and counts what is still alive. It passes only when nothing is left, one watcher ran and it held under 50 MB. Zero jobs counts as failed. On a pass the guard switches `watcher` on, and only jobs that start after that use the one watcher; a running job keeps its own to its end. The engine runs this trial by itself at its start when no record exists for the watcher's file (none, or one made for an older file), and an owner's off stops it. A failed record of the same file waits for you to run the trial again.


The changes are `jobs`, `watcher`, `changes`, `light-window` and `sleep`. An unknown name prints an error and no number.

`trial check <change>` prints `1` only when the change is on, its record is valid and every live reading of the last 24 hours is clean. Else it prints `0`. With no live reading in that time it prints an error and no number.

`trial check --unproved` prints how many changes are on without a valid record.

`trial run jobs` runs one real job of each runbook with the servers named in `adapters.agent.denyServers` left out. It records the memory the engine's processes hold before and after each job. The trial record names each job kind that ran and each tool server that answered. It passes only when every job did its work, no job started a left-out server and at least one other server answered. On a pass the guard switches `jobs` on. It prints the result, the kinds and the servers.

`trial run changes` opens the real API on a copy of the work database, with the `changes` switch forced on there, and a window that holds the full read and applies each stream message. It makes one real change of each kind: a new ticket, a held one, a comment, a closed blocker, a moved parent, a run, a proof, two more tickets and a removed ticket. After each change it compares the window with a full read of every page of `GET /api/tickets`. Each change is one check; each ticket that differs is one mismatch. Zero checks counts as failed. On a pass the guard switches `changes` on. `--json` prints the trial record.

The copy lies in a folder beside the database, and the trial removes it at its end; the next trial removes what a killed one left. Where the disk can share blocks (APFS, Btrfs, XFS), the copy takes almost no room. Elsewhere it needs as much free disk as the database. The copy is never held in memory. When an update makes the engine run this trial at its start, the trial runs in a process of its own at low priority.

With `changes` on, the engine compares the rows it sent with the list they came from, at the first change it sends after a start and then at most once an hour, as the comparison writes every ticket to JSON. The result is a live reading that stays for a day. A difference sends one `board` signal and turns `changes` off by itself, and the old way returns with no restart.

`trial run light-window` serves the real API on a copy of the board with closed tickets and compares the short list (`?closed=short`) with a full read: equal counts, the same tickets in order, equal stage, waits and times, and no text on a closed ticket. `trial run sleep` opens a window's stream, ends it as a hidden window does, and reads again: nothing is read while it sleeps and the board reads the same on waking. A pass switches the change on. Every entry of the trial file (`light-window`, `sleep` too) has `on`, `record`, `override` and `readings`; with the change on, the engine takes a live reading every 10 minutes when the board moved, and one for each short list it serves; the one for `light-window` is a single read of the whole short list, compared with the full rows of the same list; with it off, a short request gets the full list. Clean readings with the same words that come within 5 minutes are one row that counts them (`n`, `from` the first to `at` the newest); a bad reading is always a row of its own. An owner override `off` stops either one.

Each other command prints the number alone. Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)

The front process answers reads in threads of its own, with no switch and no trial. A helper thread takes a live sample at most once a minute, only when the board changed, and compares a held board with a full read; a difference is written to the differences file and raises one alarm, and the reader goes on.

