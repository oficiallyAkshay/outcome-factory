# Memory by part

Measured with `outcome-factory memory` on the dev Mac on 2026-12-20, engine 0.47.8 with the Mac app, 8 slots. The numbers are resident memory (RSS) in MB. A shared page counts once in each process that maps it, so each total is an upper bound.

## Readings

| Part | Idle | 2 jobs | Full slots (8 jobs) |
| --- | ---: | ---: | ---: |
| serve | 57 | 426 | 426 |
| serve children (git, gh) | 0 | 28 | 28 |
| app window | 135 | 135 | 135 |
| app web view | 750 | 750 | 750 |
| job wrappers (job-process.mjs) | 0 | 102 | 518 |
| wrapper helpers (group watcher, gh) | 0 | 62 | 318 |
| agents (claude) | 0 | 540 | 1999 |
| tool servers (workspace-mcp) | 0 | 78 | 272 |
| agent commands (the tests and shells an agent runs) | 0 | 0 | 1434 |
| **total** | **942** | **2121** | **5880** |

How each column was taken:

- **Full slots:** one live run of the command at 12:34 Eastern, 8 jobs running. Each job used 238 to 503 MB, except one that ran a test suite (1730 MB, 1365 MB of it in agent commands). One job was between agent steps, so 7 agents ran.
- **Idle:** the live engine was never idle during this build: it ran 6 to 8 jobs the whole time, this build being one. The app window and its web view are the live values. Serve is a fresh `serve` on an empty local board, read after 60 seconds (72 MB at 10 seconds, 56 MB at 30 seconds, 57 MB at 60 seconds).
- **2 jobs:** not seen live, for the same reason. The column is the live serve, app and web view, plus 2 jobs of the median measured shape (wrapper 51, group watcher 31, agent 270, workspace-mcp 39 MB). A second live run at 12:37 Eastern with 6 jobs gave serve 473, web view 773 and a total of 4795 MB, which agrees.

## The 3 biggest parts to cut

The agents (claude, 1999 MB at full slots) are the biggest part, but they are Claude Code itself and the engine does not control their size. Of the parts the engine controls:

1. **The app web view: 750 to 773 MB, all the time.** One WebKit page process is the biggest single process the engine owns, at idle as at full slots. It holds the board page with its live stream. Cut what the page keeps in memory (long lists, pictures, chart history) and check that it does not grow while the window is open.
2. **The per-job node processes: about 85 MB per job, 836 MB at full slots.** Each job runs its wrapper (job-process.mjs, 51 MB) and a second node process, the group watcher (31 to 40 MB), that only checks pids every 300 ms. One shared watcher for all jobs, or a small shell loop, saves about 30 MB per job (about 250 MB at 8 jobs). One wrapper used 154 MB while it ran `gh`, so the wrapper itself can grow.
3. **Serve: 426 to 473 MB live, against 57 MB fresh and idle.** The live serve is 7 to 8 times its idle size. Find what it keeps after jobs end (caches of runs, tickets, logs or the event stream) and bound it.

Next after these: the workspace-mcp tool server starts with every agent (39 MB each, 272 MB at full slots, one grew to 171 MB), also for tickets that never use Google documents. Start it only for a job that needs it.
