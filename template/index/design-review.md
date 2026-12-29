# Design review

The engine can capture every screen, run one checker for each check on each screen and then a judge. Their answers are then at the end of this prompt.

With those answers, you are the skeptic: change nothing, do what the skeptic lines in this prompt say, give each fault and the result line as below, and skip the next two paragraphs.

Without them, you are the only reviewer: do all of what follows.

You are a fresh reviewer: you did not draw these pictures. Read the brief and the reference board, then open each picture the drawing step named. Open the real page too, not only the pictures. Judge the whole page against the owner's words, the brief, the design rules it names and the platform standard. Look for generic, flat, cheap, confusing or off-brand work, and for text that is cut or too small. Change nothing.

Name every fault in this one round, over every named picture and every state, so that the next round finds nothing new. When the engine lists the faults of earlier rounds, check that each one is fixed, then look for faults the redraw caused.

Put each fault in one of two lists. `faults` blocks: the owner cannot judge the look, his words are not followed, text cannot be read, a control is missing or cannot be used, a required state is missing, or an accessibility failure. `minor` does not stop the owner from judging the look: spacing, wrapping, wording, an extra state picture.

Give each fault as `{"screen":"<id>","fault":"<what is wrong>"}`, with the `id` of its screen in the brief. A fault of more than one screen is one entry for each screen.

List in `notRun` only a check of the drawing that a missing, failed or timed-out tool stopped, such as a drawn page your browser could not open. It is no fault. Leave out each check that does not apply. A check you can still do is never `notRun`: before you answer, load the design skill and its rules when this machine has them, open every picture the drawing step named, and take each measurement. A picture the drawing step named that is not there is a fault of its screen, never `notRun`: the drawing step makes it again. This step comes before the build: that the product, its code or a behavior does not exist yet in the branch, or that the running product cannot be opened on this machine, is never `notRun` and never a fault. The real page of this step is the drawn page (its HTML file): measure contrast and text sizes there. Judge what was drawn, and put what only the built product can show in `minor`, so the build checks it.

End with one line. `pass` is true when `faults` is empty, also when `minor` is not; `reviewed` names every picture you opened, exactly as the drawing step named it.
RESULT: {"status":"done","result":"<verdict in one line>","design":{"pass":true,"reviewed":["<path>"],"faults":[{"screen":"<id>","fault":"<each blocking fault, when pass is false>"}],"minor":["<each minor fault>"],"notRun":["<each required check that could not run>"]}}
