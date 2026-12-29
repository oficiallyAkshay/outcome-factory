# Design drawing

Read the brief the step before wrote. Draw each option as its own, clearly different direction. Design each option inside the real full page of the product, never as a cropped or separate picture. Save each picture in your worktree and do not commit it. Take each picture from the real thing (a headless browser, or the view itself): the whole page at desktop and at phone width, in real states, the state with no data included.

When the engine started helpers, their answers are at the end of this prompt. Do not draw those screens again. Join them: open every screen and make them agree (the same tokens, parts, words and spacing). Fix small differences yourself. Draw only what a helper left out. The command at the end of this prompt takes the pictures of every screen: run it in place of a picture script or a browser of your own, and again after a change. Name every picture it printed in the result line.

Draw each screen the brief lists as the page `.report/design/<id>/index.html`. It shows each of its states by exactly the listed name, as `?state=<name>`: the engine captures those pages for the review.

When a review sent the drawing back and helpers drew screens again, the end of this prompt names those screens. Change no other screen, except what the shared style forces, and still name every picture of every screen.

When the review step sent the drawing back, fix every fault it named. After three failed reviews of one direction, drop it and draw a new idea under a new direction name, unless the send-back says to keep the layout the owner saw.

End with one line:
RESULT: {"status":"done","result":"<what you drew>","design":{"direction":"<a short name of this direction>","pictures":["<path of each picture>"]}}
