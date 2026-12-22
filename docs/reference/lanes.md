# lanes

```bash
outcome-factory lanes [--json]
```

Lists the lanes with their mode, slots and what each one takes (the repositories or teams of a lane, the jobs of a pool).

| Flag | What it does |
| --- | --- |
| `--json` | Print id and mode as JSON. |

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)

## Remote slots

`adapters.agent.remoteSlots` lets some runs do their agent steps on another machine. It names one job-runner command and how many runs may be there at once:

```json
"agent": { "remoteSlots": { "cmd": ["poolshark"], "slots": 6, "repos": ["my-private-repo"], "timeoutMin": 120 } }
```

- `cmd`: the command and its first arguments. The engine calls `<cmd> run --kind judgment --repo <name> --branch <branch> --timeout <minutes>` with the prompt on stdin and reads the answer on stdout, and `<cmd> cancel <id>` to stop a job. Exit 0 is done; exit 2, 3 or 10 means the job never started; any other code is a failed job. `<name>` is the last part of the repository's remote address.
- `slots`: the remote cells. The local cells are the machine total less this number.
- `repos`: the repositories (their names in `adapters.repos`) whose runs may go there. List only private repositories: the check for private words does not run on the other machine.
- `home`: optional, one name of `adapters.repos`. A run with no repository of its own (an outcome's review) then also takes a remote cell: it works there in a checkout of that repository's default branch and pushes nothing. Without it such a run is local.
- `timeoutMin`: the longest job the command accepts (default 120). `downSec`: how long no run is placed there after a job that was not taken (default 300).

A new run of a listed repository takes a remote cell while one is free, else a local cell. Before each agent step the engine pushes the ticket branch; the command runs the agent in its own checkout of that branch and pushes its commits; the engine then fast-forwards the run's worktree, so the checks, the push and the pull request work as for a local run. The agent there names its last commit in its RESULT line (`"commit"`, or `null` for none). A commit the fetched branch does not hold, or a branch that came back with no new commit and no commit named, fails the step with the reason: the commit stays on the other machine, so the ticket is never closed as already on main. A picture the agent's RESULT names (a screenshot, the picture of a choice or a finding) is never committed to the ticket branch: the agent pushes it to a branch of its own, `pictures/<ticket branch>`, and the engine copies it into the run's folder, hidden from git, and deletes that branch. A transfer that fails makes the step wait and try the transfer again, without a new job and without a question to the owner. A step with 1Password items, or with edits no commit holds, runs on this machine. A remote step starts a fresh agent session each time, and shows no live steps, cost or model. A job that was not taken frees the run's place, and the engine places the run again in any free cell. An agent there that needs an app, a sign-in or a file only this machine has ends `blocked` with `"needs": "engine"`: the run frees its place, waits for a free local cell and runs the step here with that reason in its prompt, and every later run of the ticket is local. Nobody is asked; a step here that answers the same asks the owner like any blocked step. A stop cancels the job on the other machine. `GET /api/cells` lists every cell with its run and step.
