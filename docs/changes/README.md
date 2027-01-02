# Changes since the changelog list closed

**This folder is closed too.** A new change goes in a change file under [`.shipsheet/changes/`](../../.shipsheet/changes/): the front matter holds the kind (and, for a feature, its title, note and picture), and the text below it is the developer entry that used to go here. Shipsheet reads it ([the change file reference](https://github.com/outcome-factory/shipsheet/blob/main/docs/reference/change-file.md)). The files below stay as they are.

Each change that merges adds its changelog entry here as its own file. It never adds a line to [../changelog.md](../changelog.md): every pull request wrote its line at the top of that file, so each merge put every other open pull request into conflict.

- One file for each change: `<date>-<a few words>.md`, for example `2026-12-13-changelog-entries-as-files.md`. The date is the day you write it (`YYYY-MM-DD`). The words are lowercase and joined by hyphens.
- The file holds the entry: one paragraph in the form the changelog lines have, with no leading `- ` and no heading. Write it by the [plain-writing guide](../plain-writing.md).
- Sorted by name, the files are in date order, oldest first.

`tests/changelog-entries.test.mjs` checks the name and the text of each file, and fails a pull request that adds a line to the closed list in `docs/changelog.md`.
