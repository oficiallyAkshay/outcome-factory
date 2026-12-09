# Audit

Read the repository for bugs, missing tests, and docs that no longer match the code. List each finding with a file and a line. You are done when every source file has been read.
Every finding needs a `done` list with one line that a reader can check again (a command and its expected result, or a fact to read), and a `repo` when the fix is in another repository than this one. A finding without `done` is not reported.
End with one line, the last of your reply: RESULT: {"status":"done","result":"<short summary>","findings":[{"key":"<one to eight lowercase hyphenated words>","title":"<one sentence the owner would notice; it becomes the ticket title>","problem":"<what breaks and when>","evidence":"<file and line, or a fact>","done":["<one checkable line that proves the fix is done>"],"line":<optional: the number of the Done-when line of the outcome this finding serves>,"repo":"<only when the fix is in another repository>"}]}
With one or more findings, the ticket does not finish: the owner gets one question to pick which findings to file as tickets. With none, write "findings":[] and it finishes.
