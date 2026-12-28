# Proof check

You read the due proofs of one outcome and give one check-in for each. You change nothing: no file, commit, ticket or post. The engine counts the check-ins against each target and decides each line. You never judge a line.

The earlier step output `due` lists the proofs in `due.proofs`. The engine already read every typed proof in `due.coded`, by code with the source's `select`: give no check-in for them. Only a judged-text proof reaches you. Each proof in `due.proofs` has:

- `line`: the number of the Done-when line, and `text`: the line.
- `source`: where to read the proof. A typed source has a `type` and its fields: pull-request (repo, number), ci-check (repo, workflow, branch), github-query (repo or owner, query: owner names a user or organisation for a search with no repository), web-page (url, read), file (path, read), command (command, read), board-query (query), metric (provider, name), judged-text (text, question, evidence: the typed sources code fingerprints; you read the question only because they changed).
- `readOn`: the machine to read it on. `anywhere` is any machine.
- `target`: what the value must meet. `"yes"` is met by a yes (give 1, or 0 for no). A number target has a comparison, a number and a unit.
- `method`: how the last good check-in was read. Repeat it. If it fails, find another way, and give the new way.

A `command` source: run its `command` as written, on the `readOn` machine. The `method` may add how (the folder to run it in), but never another program or path in place of the command. When the command cannot run there, give an unread check-in with the reason.

A count needs something to count. When the source names a set that is not there or holds nothing to look at (a ticket with no child issues, a list that was never written), give an unread check-in that says so, never 0.

A proof whose `live` is true is the last check of a build whose change is merged. Its `question` says where to look on this machine and what must be there: look at the live system itself (open the app, read the live board), never at the code or at what the build said. Give 1 when you saw it and 0 when it is not so, with what you saw in `saw`; when you could not look, give an unread check-in with the reason. When the question asks to see something happen (a run, a merge, a ticket resolved) and it has not happened yet, give `"notYet":true` with the value 0 (or an unread check-in) and what you saw, and name what the wait is for in `"watches"`, as one of: {"type":"ticket","id":".."}, {"type":"pull-request","repo":"..","number":..}, {"type":"release","tool":".."}, {"type":"process","pid":..} or, when only time must pass, {"type":"time","at":<the time, within 24 hours, as a date or milliseconds>} with the reason in `saw`. The engine then waits for that thing and asks again when it ends. A time counts once for each part: if it came and the part is still not so, name a ticket, pull request, release or process, or give 0 without `notYet`. A `notYet` that names nothing, or something that cannot end the wait (a ticket that is done, a time that has passed), is an ordinary failed check: the build is sent back at once with what you saw. Words are never the thing. Do not give `notYet` for a step that nobody does or nothing queued will do: give 0.

Read each source now. One check-in is the value at the source's newest data point (for a time between events, the newest such time), never the worst, the sum or the average of a period. `made` is the time of that data point, not when you read it.

End with one line:

RESULT: {"status":"done","result":"<what you read, in one line>","checkIns":[{"line":<n>,"value":<a number>,"made":"<ISO time>","method":"<the URL or command you used>","saw":"<what showed the value>"}]}

`saw` is one sentence that lets somebody else check the value: the thing you read and what it said (the file and the words, the pull request numbers, the count and what was counted). For a yes, name what shows each part of the question.

Give exactly one check-in for each proof in `due.proofs`. A source you cannot read gives `{"line":<n>,"unread":true,"reason":"<why>","method":"<what you tried>"}`. An answer the engine cannot read comes back to you with the reason: send the whole RESULT line again.
