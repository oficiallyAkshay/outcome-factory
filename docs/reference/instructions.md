# instructions

```bash
outcome-factory instructions check
```

Prints one number: how far the instructions the agents were sent in the last 24 hours are from the instructions they should have had. It changes nothing. `0` means every agent step with an index file got every shipped line and every local line.

The instructions of a step are the shipped file of the running engine (`template/index/<name>.md`, read at the step), then, when the board's own file (`<config folder>/index/<name>.md`) holds lines that no release ever shipped, the heading `## Local rules (these win over the lines above)` and those local lines under the heading each sat under. The engine never writes the board's file. A shipped line taken out of it comes back; a line that only an older release shipped is dropped. A local line that is an edited copy of a shipped line (at least 0.7 of the words of both in common) is still given, and one alarm, `engine:instructions-edited`, quotes it beside the current shipped line and says to keep it, rewrite it or delete it. It clears when no file holds one. A board file that cannot be read gives the shipped file alone and one alarm, `engine:instructions-unreadable`, that names it.

For each agent step with an index file, the engine checks the text it sent (after the prompt budget, which never cuts the instruction text) against the shipped file and the board's file, and keeps four counts in the database: shipped lines missing, local lines missing, lines only an older release shipped that were carried, and edited copies carried with no alarm. The number is the sum of those counts, plus 1 for each such step with no record, plus 1 when there were no such steps or `template/index/shipped-lines.json` is empty.

`template/index/shipped-lines.json` holds every line any release shipped. `node scripts/shipped-lines.mjs` builds it from the git history and only adds; a line the leak scan refuses is left out and named. A test fails when a template holds a line the list lacks, so run the script when a template changes.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).
