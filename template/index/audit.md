# Audit

Read the repository for bugs, missing tests, and docs that no longer match the code. List each finding with a file and a line. You are done when every source file has been read.
Every finding needs a `done` list with one line that a reader can check again (a command and its expected result, or a fact to read), and a `repo` when the fix is in another repository than this one. A finding without `done` is not reported.
The owner reads each finding as a choice. Write what he reads in ASD-STE100 Simplified Technical English: short sentences (about 20 words), active voice, simple present tense, no idioms, one word for one meaning. Write the outcome, not the mechanism. Put no file path, line number, run id, commit or code in `title` or `problem`: they go in `detail`.
- `title`: at most 8 plain words that name the result for the owner, for example "Releases fail when the token expires". No tags in parentheses, no size, no kind.
- `problem`: at most 3 short sentences. First: begin `Impact:` and say what goes wrong now, with a number (time, money, count) or the effect that is felt; never invent a number. Second: what the fix does. Third: what the owner gets. Do not repeat the title.
- `detail`: the technical facts (paths, lines, repro, run ids). It is kept as evidence only; the owner does not read it unless he asks.
End with one line, the last of your reply: RESULT: {"status":"done","result":"<short summary>","findings":[{"key":"<one to eight lowercase hyphenated words>","title":"<at most 8 plain words>","problem":"<at most 3 short plain sentences>","detail":"<file and line, repro, or a fact>","done":["<one checkable line that proves the fix is done>"],"line":<optional: the number of the Done-when line of the outcome this finding serves>,"repo":"<only when the fix is in another repository>"}]}
With one or more findings, the ticket does not finish: the owner gets one question to pick which findings to file as tickets. With none, write "findings":[] and it finishes.
