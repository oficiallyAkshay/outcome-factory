# Config repositories

Every machine that runs jobs keeps the latest main of each listed private repository as real files in `<home>/.outcome-factory/pins/<name>`, and jobs read their rules and skills from those files. `<name>` is the part after the slash.

```json
"agent": {
  "configRepos": [
    { "address": "example/rules", "needs": ["design"] },
    { "address": "example/skillset", "skills": ["skills/review"] }
  ],
  "designInstructions": "~/design.md"
}
```

- `address`: the repository as `owner/name`.
- `skills`: optional, folders in the repository that a Linux cell links as skills. A Mac and the engine's machine link none.
- `needs`: optional, the kinds of work that must not run unless this repository is current. The one kind is `design`.

With the list unset or empty, nothing changes. A change to it needs a restart. A Mac receiver takes the same list as `configRepos` in its `config.json`, and a cell as the variable `CELL_CONFIG_REPOS`.

## When the files are updated

A job service updates them before each job. The engine does the same before a step it starts itself. An update that fails is tried once more; after that the older files stay.

Work that needs a repository which is not current does not run on them:

- A job service refuses a `--needs design` job before it takes it, with a text that starts `config-behind:`. That step goes to the next place. The machine is not marked down, the cell is not marked dead and no fault is counted.
- A design step the engine would start itself goes to another place in the same way.
- When no place can take it, or the step can run only on the engine's machine, it is tried again in 5 minutes.
- A place left this way is left for that step only: once the step ends, later steps of the run may go there again.

Every other work runs on the older files.

## Design steps

`adapters.agent.designInstructions` is a text file (`~` is the home folder; a relative path starts at the install folder). Every design step gets its whole text in the prompt, before the design skill line. It is read again for each step, and a file that cannot be read fails the step with the reason. A file in a listed repository's folder under `pins` is read after an update: while that repository is not current and design needs it, or the file is not there yet, the step waits and is tried again in 5 minutes. A design step sent to another machine or a cell carries `--needs design` while the list is set.

## Pasted rules

A step on another machine whose instructions name the pins folder gets the filled rule files in its job ([lanes](lanes.md)). A place whose own sheet says it holds every listed repository gets none: its job runs the filler on its own files. The sheet of the cell the step goes to counts; when that cell is not known, every cell sheet of the last hour must say so.
