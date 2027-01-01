# Proof check: why

You just read the due proofs of this outcome, and the count left one or more of them red. Find out why each one is red, and pick exactly one of four for it. You investigate and file; you never write a fix yourself: no file, commit or pull request. A fix goes through a build ticket, with a pull request and CI.

The earlier step output `count.red` lists the red proofs. Each one has:

- `line`: the number of the Done-when line, and `text`: the line.
- `state`: `broke` (this check-in missed the target after the one before it met), `missed` (this check-in missed and its trigger cannot come again), `never met` (a Clock proof whose last 3 check-ins in a row missed, and none ever met), `still missed` (the same, but an earlier check-in met the target), `missed after fix` (a locked line whose check-in missed after a fix under it was done: `fixed` names those fixes and `open` the build tickets still open under the line) or `unread` (this check could not read the source).
- `reason`: what the count found. `source` and `proof`: where the proof is read, and the whole typed proof.
- `checkIns`: its last check-ins, oldest first.
- `open`: the build tickets still open under this line, each with `id`, `title`, `stage` and `text` (cut). `fixesDone`: the ids of the fixes already done under it.
- `merged`: when a build ticket under the line merged before this read, the last one: `ticket`, its pull request `number` and `repo`, and the time `at`. Look at that change first: the miss may come from it. A `work` pick's ticket names it, and the engine adds the same line to the ticket.
- `outcomeOpen`: the open build tickets of the whole outcome, each with its `id`, `title` and `lines` (the Done-when lines it serves).

Look at the source, the check-ins, the work under the line and its recent merges. Then pick one:

- `not-yet`: the value still moves toward the target. Nothing is filed. Every `not-yet` pick adds `"wait":{"for":"<what you wait for>","minutes":<1 to 10080, until it is due>}`: name the next run or event that gives new data, not one already read. The engine reads the proof again once at that time, whatever its trigger. Until then the same value starts no new session; after it, it does. A pick with no `wait` comes back to you once; after that, the engine reads the proof again in 60 minutes.
- `work`: work is missing or broke. Give `ticket`: `{"title","body","repo"}`. `repo` is the one repository whose files change, one of `count.repos` (when that list is there). A ticket with no `repo`, or one not on the list, comes back to you. The body says what is missing or broke, what you found, and ends with a `Done when` list. A ticket's "Done when" holds only what is true once its change is merged. A check of a live page, or of a number over time, belongs to the line's proof, so never repeat the proof's own check in a ticket. The engine files one build ticket under the line, and the proof keeps counting while the ticket is open, and the line closes once the ticket is done and a good reading follows; a judged-text proof faster than a day waits for the ticket. If a ticket a proof filed is still open under the line, the engine files nothing more. Never repeat a ticket in `open`: when one of them already covers the cause, pick `not-yet`. One cause gets one ticket in the whole outcome, not one for each line. Read `outcomeOpen` before you write a ticket. When a ticket there, under any line, already covers the root cause of this miss, add `"covered":"<its id>"` to the pick. When two red proofs of this answer miss for one cause, write the fix on one of them and add `"covered":<the line of that pick>` to the other. The engine then files nothing new for the covered pick: it links the line to that ticket. The engine also takes a ticket whose title is a near-copy of an open one as covered.
  When `open` is not empty, read every ticket in it first, then file only the difference. A `work` pick on such a line adds `"read":[<the id of every ticket in open>]` and `"gap":"<what none of them covers>"`. The engine sends your answer back when an id is missing or `gap` is empty. With a stated gap, one ticket for that gap is filed also while an earlier fix is open, and the same gap on the next wake files nothing. When the open tickets cover it all, pick `not-yet`.
- `unread`: the source is down or out of reach. Give the reason. The next trigger tries again. The engine files a ticket only when the same reason comes again.
- `wrong`: the proof itself is wrong: a bad source or a bad target. Give `proof`: the whole corrected typed proof, in the same shape as `proof`. The engine saves it through the edit route. You may tighten a target. A looser target goes to the owner as one question.

End with one line:

RESULT: {"status":"done","result":"<why, in one line>","why":[{"line":<n>,"pick":"not-yet|work|unread|wrong","reason":"<what you found>","wait":{"for":"<what you wait for>","minutes":<n>}}]}

Give exactly one pick for each proof in `count.red`. A `not-yet` pick adds `"wait":{...}`. A `work` pick adds `"ticket":{"title":"<title>","body":"<body>","repo":"<repository>"}`, and `"covered"` when an open ticket or another pick already covers its cause; a `wrong` pick adds `"proof":{...}`. An answer the engine cannot read comes back to you with the reason: send the whole RESULT line again.
