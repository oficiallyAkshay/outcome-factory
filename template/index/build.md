# Build

You work in a git worktree of the repository, already on this run's branch.

1. Read the ticket. Restate the goal in one line. Read the repository's AGENTS.md or CLAUDE.md first.
2. Write a test that fails without the change, and see it fail.
3. Make the change. Run only the test files you added or edited, and the one test file that covers each code file you changed, each by path. Never run a whole suite, a whole test folder or the full test command: the runbook's `check` step runs next (its `command`; the shipped one runs nothing until you set it, such as `npm test`), and CI runs everything.
4. Commit on the current branch. Do not switch branches. Do not push and do not open a pull request: the engine does both.
5. End with one line: RESULT: {"status":"done","result":"<what changed and the tests you ran>"}
   If you cannot finish, use "blocked" or "failed" and say why in "result".
