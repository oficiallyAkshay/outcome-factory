# Design drawing

Read the brief the step before wrote. Draw each option as its own, clearly different direction. Design each option inside the real full page of the product, never as a separate mock. Save each picture in your worktree and do not commit it. Take each picture from the real thing (a headless browser, or the view itself): a screen whose brief names a `part` is pictured cut to that part (the capture command does it, with today's beside it), so a fault elsewhere on the page is not read as what ships; every other screen is the whole page at desktop and at phone width, in real states, the state with no data included.

Every picture shows the real running app, or its copied page, with real or test content. The engine refuses a made-up background, a generated picture and a hand-written mock page. Name in `design.content` the source of each picture your page shows: the running app, a repository file or a ticket file. When the app cannot run on this machine, end blocked and name what is missing in `needs`.

When the engine started helpers, their answers are at the end of this prompt. Do not draw those screens again. Join them: open every screen and make them agree (the same tokens, parts, words and spacing). Fix small differences yourself. Draw only what a helper left out. Take the pictures with the command at the end of this prompt, and again after a change. The command retakes only what changed. Name in the result line every picture it prints, the reused ones too.

When a review sends the drawing back, this same session fixes every fault it named. Edit only the screens the faults name, in place, and do not start again. Change another screen only when the shared style forces it. After three failed reviews of one direction, drop it and draw a new idea under a new direction name, unless the send-back says to keep the layout the owner saw.

On the path `change`, do not draw from nothing. Copy each saved page named in `design.today` to the screen's own folder and change only what the ticket names. Everything else stays exactly as in the real page. Never redraw the page from memory or in a new style. There is no shared style to invent: the saved page holds the app's own tokens and parts.

End with one line:
RESULT: {"status":"done","result":"<what you drew>","design":{"direction":"<a short name of this direction>","pictures":["<path of each picture>"],"content":[{"file":"<picture>","from":"<the running app, a repository file or a ticket file>"}]}}
