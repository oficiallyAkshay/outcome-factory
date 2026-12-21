# proof

```bash
outcome-factory proof audit
outcome-factory proof scenarios
```

Checks every proof of every open outcome, in every work stream, and prints one line for each fault. It reads the engine's store and each proof's source. It changes nothing and starts nothing, so a proof in a paused work stream is checked from its definition and its reach, the same as any other.

It finds these faults:

- A field of the proof is missing or does not pass the proof check (the same check the proof writer uses).
- The machine the proof is read on is not `engine Mac` (the Mac the engine runs on, always a machine) and not in `filing.machines`.
- The source cannot be reached from this machine: a web page that does not answer or answers 400 or more, a file that is not there, a command that is not on the command path (it is never run), or a repository that `gh api repos/<owner/name>` cannot read.
- An event the engine does not hear, or a chained proof (`proof-met`) that names no line of the outcome, its own line, or a line with no proof.
- The lock on the line's record does not agree with the open build tickets under the line.

Each fault line has four parts, split by tabs: the outcome, the line, the fault and its fix. The last line is the count of faults alone, so a proof can read it: `0` when every proof is clean. The exit code is 0 when the check ran, whatever the count.

The proof check run (`proof-check`, `index/proof-check.md`) is the only reader of a proof, and its why step (`index/proof-why.md`) the only one that files for a red proof: see the outcome section of the template README.

## proof scenarios

Runs every case of the proof system on a scratch engine and prints one line for each case: `pass` or `fail`, a tab, and the case. A failed case also names what went wrong. The last line is `yes` when every case passes, else `no`, so a proof can read it. The exit code is 0 for `yes` and 1 for `no`.

Each case starts its own engine on a scratch store in memory, with the local tracker and a stub agent. It reads no config, no tracker and no live data, and it changes nothing of the engine's own store. The cases go through the real scheduler, lock, proof check run and counting:

- A proof is locked while a build ticket under its line is open, and unlocks when the ticket is done.
- A clock trigger, and each event trigger: ticket done, pull request merged, CI finished, release published, run ended and report landed.
- A paused work stream writes the check-in "skipped: stream paused". A full work stream keeps the check in its queue.
- A question on another line does not stop the check. A question on the proof's own line holds that proof.
- The four red outcomes of the why step: not yet, work missing (one ticket, the proof locks, and it is checked again when the ticket is done), cannot read (a ticket only on the repeat) and proof is wrong (the source is fixed; a looser target asks the owner).
- An edit through the edit route counts again from the stored check-ins.
- A chained proof is woken by "proof met".

CI runs it in `tests/proof-scenarios.test.mjs`.

Every command except `proof scenarios` reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
