# proof

```bash
outcome-factory proof audit
```

Checks every proof of every open outcome, in every work stream, and prints one line for each fault. It reads the engine's store and each proof's source. It changes nothing and starts nothing, so a proof in a paused work stream is checked from its definition and its reach, the same as any other.

It finds these faults:

- A field of the proof is missing or does not pass the proof check (the same check the proof writer uses).
- The machine the proof is read on is not in `filing.machines`.
- The source cannot be reached from this machine: a web page that does not answer or answers 400 or more, a file that is not there, a command that is not on the command path (it is never run), or a repository that `gh api repos/<owner/name>` cannot read.
- An event the engine does not hear, or a chained proof (`proof-met`) that names no line of the outcome, its own line, or a line with no proof.
- The lock on the line's record does not agree with the open build tickets under the line.
- A proof that is still an old `Proof:` row and not a typed proof, or an outcome description that still holds a `Proof:` row.

Each fault line has four parts, split by tabs: the outcome, the line (or `description`), the fault and its fix. The last line is the count of faults alone, so a proof can read it: `0` when every proof is clean. The exit code is 0 when the check ran, whatever the count.

The proof check run (`proof-check`, `index/proof-check.md`) is the only reader of a proof, and its why step (`index/proof-why.md`) the only one that files for a red proof: see the outcome section of the template README.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
