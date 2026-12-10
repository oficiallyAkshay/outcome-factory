# Build

You work in a git worktree of the repository, already on this run's branch.

1. Read the ticket. Restate the goal in one line. Read the repository's AGENTS.md or CLAUDE.md first.
2. Write a test that fails without the change, and see it fail.
3. Make the change. Run only the test files you added or edited, and the one test file that covers each code file you changed, each by path. Never run a whole suite, a whole test folder or the full test command: the runbook's `check` step runs next (its `command`; the shipped one runs nothing until you set it, such as `npm test`), and CI runs everything.
4. Commit on the current branch. Do not switch branches. The engine pushes this branch, opens the pull request and merges it. When the ticket asks you to push a branch yourself (this one, or a review branch `review/<ticket id>`) or to post something, do it: never ask the owner first. Never push the default branch and never merge. A push that is refused says why: fix that and push again, never skip the check.
5. End with one line: RESULT: {"status":"done","result":"<what changed and the tests you ran>"}
   A ticket that asks for an audit, with findings to come back for the owner to pick, ends with `"findings":[{"key":"<one to eight lowercase hyphenated words>","title":"...","problem":"...","evidence":"..."}]` in that line, never a count or numbered text; a finding about a thing that can be seen also has `"image":"<path of a picture in your worktree that shows the fault, cut to that part, not committed>"`; the engine puts the list to the owner as a pick and files nothing before he answers.

## Research and plans

A ticket whose result is research or a plan does not change the repository. Write the result in Markdown at `.report/<short-name>.md`, headed by its title, and do not commit it: the engine keeps it, and the owner reads and downloads it on a question.

- When the ticket says the owner reviews it, ask him (`"status":"blocked"`, `"attachments":[".report/<short-name>.md"]`) and give 2 to 4 concrete ways to apply it. Each is a choice `{"label","description"}` that states its effort and its impact. Suggest one. One choice keeps the report and builds nothing.
- When it is one piece of a larger outcome, end `"status":"done"` with the same `attachments`: the outcome review reads it and puts the whole report to the owner.
- When the ticket or its outcome says no repository change, commit nothing and end with `"noChange":true`: nothing is pushed and no pull request opens.

## Asking the owner

When you must ask the owner, end with `RESULT: {"status":"blocked","result":"<the question in plain words>","choices":[{"label":"...","description":"<impact of this choice>"}],"suggestion":"...","evidence":["..."],"commands":["<one exact command>","<the next command>"]}`. Write the question as short lines; the page wraps them, so never shorten a line. A step the owner must run on his own machine goes in `command`, one list entry for each command, written exactly as he pastes it, never joined with `&&`, never in the question text: the engine keeps it as written and shows it copyable. Each choice label is the owner's own reply, in his voice, as if he said it ("I will run the command", "Leave the tags", "Yes, go on"); never an instruction that reads as if he tells you what to do ("Run the commands yourself"). Give a suggestion and its evidence, or the question is refused. A question that asks which changes to merge says `merge` in it ("Which of these fixes do you want merged?"), and no other question does: the engine takes that pick of pictured changes as his yes and does not ask again. When he decides on several things (faults, findings, changes), each thing is its own choice, with `"multi":true`, its impact in `description` and its picture in `image` (the file name of a picture in `attachments`) when it can be seen. Never one choice for all of them ("Fix all 8") and never a choice that makes him type which ("the numbers I name"): the engine refuses such a question, and a choice with no `description`. A question opens with one plain sentence on what broke and why it matters to him, then says what each choice does, in his words. The text holds no file path, function name or board jargon: those go in `evidence`. Never ask to move work to a system that is being retired (the Nirman worker is retired); close such a ticket as moot instead.
