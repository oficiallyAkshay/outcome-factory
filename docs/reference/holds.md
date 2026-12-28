# slots holds

```bash
outcome-factory slots holds [--json]
outcome-factory slots holds --release "<text>" [--json]
```

A hold keeps a ticket off a machine. There are two kinds: a need that a step gave ([where a run may go](lanes.md#where-a-run-may-go)), and a hold that an earlier version wrote.

`slots holds` lists them. Each row has the ticket, its stage, its repository, the need, the step, the time and the full reason, and the last line is the count. It reads only and changes nothing. The repository is a field of its own: it never says what is missing. `--json` gives the same rows, each with its stored row (`key` and `value`).

`slots holds --release "<text>"` lets go of each hold whose reason has the text, exactly as you write it. It first saves the rows to a new file beside the work database, `released-holds-<time>.json`, and then prints how many it let go and the file. With no such hold it writes no file and prints 0. With no text it changes nothing and fails. A build session may not run it.

A ticket that is let go is placed by the plain rule at its next start. When it still needs the thing, its next step says so again.

A refusal by the job sender writes no hold: that run goes on here, and the next run of the ticket goes anywhere. When 3 tickets are refused with the same words within 30 minutes, one alarm (`engine:job-refused`) names the reason. It ends once a job is taken and no row of refusals is left in the 30 minutes.

Back to the [README](../../README.md) · [all commands](./)
