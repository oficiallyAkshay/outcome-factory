# runbook

```bash
outcome-factory runbook check
```

Checks that every named step, wait, runbook and filed blocker exists and that there are no cycles. It exits 1 on the first list of problems.

## Board facts for a step on another machine

An agent step may carry `"facts": [...]`. When the run's step goes to another machine (a remote slot or a Railway cell), the engine reads these facts, read only, and gives them in the step's prompt. The step then needs no door into the engine.

| Fact | What the step reads |
| --- | --- |
| `status` | the ticket counts by stage, the guard reason and the stopped tickets |
| `alarms` | each open alarm: key and text |
| `cells` | the runs on each kind of cell and each Railway cell's state |
| `ticket:<id>`, `outcome:<id>` | that ticket with its children and the newest 40 runs of both |
| `settings:<name>,...` | the settings named, from `remoteSlots.slots`, `remoteSlots.timeoutMin`, `remoteSlots.downSec`, `remoteSlots.guard`, `remoteSlots.steps`, `burst.cells`, `burst.maxCells`, `model`, `models`, `promptBudget` and `limits` |

A token, a secret, a key, a password or the whole settings file is never given: that name is refused, the prompt says why, and nothing of it is read. The text is masked like each other text that leaves. A step that must change or run something on the engine's machine still goes there.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
