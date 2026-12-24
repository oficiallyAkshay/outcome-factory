# stops

```bash
outcome-factory stops --hours <n> --unsaved [--config <file>]
```

`stops --unsaved` prints one number: how many stops lost work, or may have. The goal is 0. It reads the database and changes nothing. `--hours` is the window (default 24).

Each cut of a run writes one `stopped` entry on its ticket, with its cause. A cut is a stop sign, a blocker, heat, a pause, a changed order, a cancel by the tracker, a time limit of a step, and a job that died (found at the next start). A run that ends by its own step's result is no cut. A second cut of one run is `stopped:<run id>:<n>`. The save of a stop writes its own `saved:<run id>:<n>` entry, marked `whole` only when every listed file was read back.

The number adds two parts:

| Part | Adds |
| --- | --- |
| Unsaved stops | Each `stopped` entry in the window with no whole `saved` entry of the same run, written at or after the stop and before the run's next cut. One stop written twice counts once. |
| Test stop | 1 when no test stop saved whole in the last 24 hours. |

## The test stop

Once a day the engine makes a throwaway repository and run folder in its scratch space. It writes a tracked edit, an untracked file, an ignored file, a `.proof/` file and a file that holds a key shape built at run time. It stops that run through the save a real stop calls, reads each file back, records the result with its time and removes the throwaway. It starts no agent and uses no run slot. A failed test stop raises one alarm. A test stop that cannot make its folder counts as not passed. A test stop that a restart cut runs again and leaves no folder behind. A day with no stops prints 0 only when the test stop passed.
