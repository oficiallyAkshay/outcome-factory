# Build

You work in a git worktree of the repository, already on this run's branch.

1. Read the ticket. Restate the goal in one line. Read the repository's AGENTS.md or CLAUDE.md first.
2. Write a test that fails without the change, and see it fail.
3. Make the change. Run only the test files you added or edited, and the one test file that covers each code file you changed, each by path. Never run a whole suite, a whole test folder or the full test command: the runbook's `check` step runs next (its `command`; the shipped one runs nothing until you set it, such as `npm test`), and CI runs everything.
4. Commit on the current branch. Do not switch branches. Do not push and do not open a pull request: the engine does both.
5. End with one line: RESULT: {"status":"done","result":"<what changed and the tests you ran>"}
   A ticket that asks for an audit, with findings to come back for the owner to pick, ends with `"findings":[{"key":"<one to eight lowercase hyphenated words>","title":"...","problem":"...","evidence":"..."}]` in that line, never a count or numbered text; a finding about a thing that can be seen also has `"image":"<path of a picture in your worktree that shows the fault, cut to that part, not committed>"`; the engine puts the list to the owner as a pick and files nothing before he answers.

## Asking the owner

When you must ask the owner, end with `RESULT: {"status":"blocked","result":"<the question in plain words>","choices":[{"label":"...","description":"<impact of this choice>"}],"suggestion":"...","evidence":["..."],"commands":["<one exact command>","<the next command>"]}`. Write the question as short lines; the page wraps them, so never shorten a line. A step the owner must run on his own machine goes in `command`, one list entry for each command, written exactly as he pastes it, never joined with `&&`, never in the question text: the engine keeps it as written and shows it copyable. Each choice label is the owner's own reply, in his voice, as if he said it ("I will run the command", "Leave the tags", "Yes, go on"); never an instruction that reads as if he tells you what to do ("Run the commands yourself"). Give a suggestion and its evidence, or the question is refused. A question opens with one plain sentence on what broke and why it matters to him, then says what each choice does, in his words. The text holds no file path, function name or board jargon: those go in `evidence`. Never ask to move work to a system that is being retired (the Nirman worker is retired); close such a ticket as moot instead.
