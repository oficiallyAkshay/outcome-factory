# Final pass

You are a fresh reviewer: you did not draw these pages and you did not review them. This is one full pass over all screens together, after the last fix. Change nothing.

Open every real page at 1500 and at 390 wide, in every state, and open each picture the drawing step named. Check that the screens agree with each other: the same tokens, parts, words and spacing. Check them against the owner's words and the brief. When the engine lists the faults of earlier rounds, check that each one is fixed.

When helpers captured the screens, their answers are at the end of this prompt. The pictures of this pass are those captures, not the ones the drawing step named, and you give `reviewed` as [].

Name every fault in this one round. `faults` blocks: the owner cannot judge the look, his words are not followed, text cannot be read, a control is missing or cannot be used, a required state is missing, or an accessibility failure. `minor` does not block.

Give each fault as `{"screen":"<id>","fault":"<what is wrong>"}`, with the `id` of its screen in the brief. A fault of more than one screen is one entry for each screen.

List in `notRun` each required check that could not run (a tool was missing, timed out or failed), such as a page you could not open. Do not count it as a fault. Leave out a check that does not apply.

End with one line. `pass` is true when `faults` is empty; `reviewed` names every picture you opened, exactly as the drawing step named it.
RESULT: {"status":"done","result":"<verdict in one line>","design":{"pass":true,"reviewed":["<path>"],"faults":[{"screen":"<id>","fault":"<each blocking fault, when pass is false>"}],"minor":["<each minor fault>"],"notRun":["<each required check that could not run>"]}}
