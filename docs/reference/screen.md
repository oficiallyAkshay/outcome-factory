# screen

```bash
outcome-factory screen history <repo> [--config <file>]
```

`screen history` is for before a repository goes public. It reads every commit of every branch, merge commits and binary files included, and names each commit whose message, added lines or file names hold a private word (never the word), then prints the count, or `history clean`. It exits 1 on a hit, and refuses when the config sets no word list (`screen.wordsFile`).

The screen also reads what an agent run pushes by itself. A run may push its own ticket branch and `review/<ticket>` branches its ticket names, never the default branch. A pre-push hook, set only in the environment of that agent session, runs the screen; a stop refuses the push and prints the reason. A web address stops a push only when it holds a word from the private word list (`screen.wordsFile`): the list is a deny list, so put private addresses there. Any other address, new or old, passes.

The same session's pre-commit and commit-msg hooks read each commit as it is made: its added lines, file names and message. A private word or a key-shaped line refuses the commit and names the file, the file name or the message and the word, so a hit never sits in several commits. A private repository is not read for private words there; key shapes still are. A protected path refuses the push too. That one stop is the owner's to allow: the agent ends its turn, the engine asks him once for those exact lines, and after `Send them` the agent starts again and its push passes. A changed line asks again. The repository's own pre-commit and commit-msg hooks run first, and one that refuses still stops the commit.

An agent step for a repository that is not private reads the private word list in its prompt before it writes, read again at each step, less the names of public repositories. A repository whose visibility cannot be read counts as public. The words go only in the prompt sent to the agent: the prompt the engine stores for the run never holds them. A run's worktree ignores `.proof/` and `.report/` through its own excludes file, so `git add .` passes them by and no repository has to change.

The private word list fails closed. The screen refuses to pass anything, and says why, when the list that `screen.wordsFile` names is missing, cannot be read, is empty (no line holds a pattern), or is stale. Stale means that the list was last changed before one of its sources was: `screen.wordsSources` lists the files or folders the list is made from, and the screen compares their modification times with the list's. A folder counts by its own time, which changes when an entry in it is added, removed or renamed; name a file to follow its edits. A source that cannot be read also refuses. To clear a stale stop, make the list again from its sources. With no `screen.wordsSources`, the list is never stale.

Every command reads `--config <file>` (default `outcome-factory.json` in the current folder).

Back to the [README](../../README.md) · [all commands](./)
