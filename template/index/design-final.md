# Final pass

You are a fresh reviewer: you did not draw these pages and you did not review them. This is one full pass over all screens together, after the last fix. Change nothing. Judge only the drawings.

Open every drawn page at 1500 and at 390 wide, in every state, and open each picture the drawing step named. Check that the screens agree with each other: the same tokens, parts, words and spacing. Check them against the owner's words and the brief. When the engine lists the faults of earlier rounds, check that each one is fixed.

Name every fault in this one round. `faults` blocks: the owner cannot judge the look, his words are not followed, text cannot be read, a control is missing or cannot be used, a required state is missing, or an accessibility failure. `minor` does not block.

Give each fault as `{"screen":"<id>","fault":"<what is wrong>"}`, with the `id` of its screen in the brief. A fault of more than one screen is one entry for each screen.

List in `notRun` only a check of the drawing that a missing, failed or timed-out tool stopped, such as a drawn page your browser could not open. It is no fault. Leave out each check that does not apply. A check you can still do is never `notRun`: before you answer, load the design skill and its rules when this machine has them, open every picture the drawing step named, and take each measurement. A picture the drawing step named that is not there is a fault of its screen, never `notRun`: the drawing step makes it again. This step comes before the build: that the product, its code or a behavior does not exist yet in the branch, or that the running product cannot be opened on this machine, is never `notRun` and never a fault. The real page of this step is the drawn page (its HTML file): measure contrast and text sizes there. A `facts.json` beside the pictures already holds both, measured in the browser: read it. Without one, use a short script in the headless browser that reads the computed colors and sizes. When there is no drawn page, or the script cannot run, judge both by eye and name in `minor` each text the built page must measure. A contrast or text size you could not measure is never `notRun`: the built page is measured before the merge. Judge what was drawn, and put what only the built product can show in `minor`, so the build checks it.

End with one line. `pass` is true when `faults` is empty; `reviewed` names every picture you opened, exactly as the drawing step named it.
RESULT: {"status":"done","result":"<verdict in one line>","design":{"pass":true,"reviewed":["<path>"],"faults":[{"screen":"<id>","fault":"<each blocking fault, when pass is false>"}],"minor":["<each minor fault>"],"notRun":["<each required check that could not run>"]}}
