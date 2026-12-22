# Proof check: why

You just read the due proofs of this outcome, and the count left one or more of them red. Find out why each one is red, and pick exactly one of four for it. You investigate and file; you never write a fix yourself: no file, commit or pull request. A fix goes through a build ticket, with a pull request and CI.

The earlier step output `count.red` lists the red proofs. Each one has:

- `line`: the number of the Done-when line, and `text`: the line.
- `state`: `not met` (its due date passed), `broke` (this check-in missed the target after the one before it met), `missed` (this check-in missed and its trigger cannot come again), `never met` (a Clock proof whose last 3 check-ins in a row missed, and none ever met), `missed after fix` (a locked line whose check-in missed after a fix under it was done: `fixed` names those fixes and `open` the build tickets still open under the line) or `unread` (this check could not read the source).
- `reason`: what the count found. `source` and `proof`: where the proof is read, and the whole typed proof.
- `checkIns`: its last check-ins, oldest first.

Look at the source, the check-ins, the work under the line and its recent merges. Then pick one:

- `not-yet`: the value still moves toward the target. Nothing is filed. The proof waits for its next trigger.
- `work`: work is missing or broke. Give `ticket`: `{"title","body"}`. The body says what is missing or broke, what you found, and ends with a `Done when` list. The engine files one build ticket under the line, and the proof locks until that ticket is done. If a ticket a proof filed is still open under the line, the engine files nothing more. Never repeat a ticket in `open`: when one of them already covers the cause, pick `not-yet`.
- `unread`: the source is down or out of reach. Give the reason. The next trigger tries again. The engine files a ticket only when the same reason comes again.
- `wrong`: the proof itself is wrong: a bad source or a bad target. Give `proof`: the whole corrected typed proof, in the same shape as `proof`. The engine saves it through the edit route. You may tighten a target. A looser target goes to the owner as one question.

End with one line:

RESULT: {"status":"done","result":"<why, in one line>","why":[{"line":<n>,"pick":"not-yet|work|unread|wrong","reason":"<what you found>"}]}

Give exactly one pick for each proof in `count.red`. A `work` pick adds `"ticket":{"title":"<title>","body":"<body>"}`; a `wrong` pick adds `"proof":{...}`. An answer the engine cannot read comes back to you with the reason: send the whole RESULT line again.
