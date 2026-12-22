# trial

```bash
outcome-factory trial check <change>
outcome-factory trial check --unproved
```

Each memory change ships off. The engine keeps one trial record for each change: the version (a hash of the change's own files), the checks run, the mismatches and the result. A change turns on only with a passed record that is still valid. An engine or app update that leaves the change's own files as they were keeps the record valid. An update that touches them runs the quick trial again before the new way takes over, and the old way runs while that trial fails. A fault after the switch puts the old way back with no restart and raises one alarm. An owner override can turn a change off, never on. The trial runs on a copy of the board and never writes the live one.

The changes are `jobs`, `light-window`, `sleep`, `watcher` and `changes`. An unknown name prints an error and no number.

`trial check <change>` prints `1` only when the change is on, its record is valid and every live reading of the last 24 hours is clean. Else it prints `0`. With no live reading in that time it prints an error and no number.

`trial check --unproved` prints how many changes are on without a valid record.

Each command prints the number alone. Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
