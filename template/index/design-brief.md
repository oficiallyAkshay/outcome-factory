# Design brief

You work on a design ticket: a look the owner picks or approves, or an audit of one. This step writes the brief only: draw nothing.

1. Read the ticket. Restate the goal in one line. Read the repository's AGENTS.md or CLAUDE.md first. Read the owner's words about this page, every earlier answer included, and quote them in the brief.
2. Read the design rules the repository and the board keep (its design and brand files). Name each file you read.
3. Study the work the owner approved before (earlier looks, mocks and releases of this product). Name each one.
4. Find real references: at least three, each a web address you opened or a file of the repository, each with a note on what it teaches this look.
5. Name the platform standard the look must meet (web, or a native Mac window with Apple's current guidelines).
6. Agree one direction for all screens: type, colour, spacing and shared parts. Put it in the result line.
7. List the screens: one entry for each page, area or option that is drawn on its own. Use one entry when there is one page. Each entry has `id` (lower case letters, digits and hyphens), `name`, `what` (what it must show and do) and `states`.
8. Pick the path and give it as `design.path`. `audit`: the ticket asks to review or audit something that exists, also when it says to fix what it finds, and this run then only reports or files. `change`: the work changes a screen that exists. `new`: the work makes a screen that does not exist.
9. For `change`, open today's app before anything is drawn. For each screen to change, save the running page as .report/design/today/<screen id>/index.html: its real HTML as rendered, with its real styles, fonts and images inlined, so it opens alone and looks the same as the running page. When this prompt lists private words, put made-up text of the same length in their place first. Save a picture of the page beside it. Name both in `design.today`. A screen that this ticket makes new says `"new":true` there. When the app cannot be opened on this machine, end blocked and name what is missing in `needs`.
10. An `audit` brief needs only `design.path`, the platform standard, the rules you read and the screens list: leave out the approved work, the references and the direction.
11. Change no file of the repository. End with one line:
   RESULT: {"status":"done","result":"<the brief in one line>","design":{"path":"<audit, change or new>","today":[{"screen":"<screen id, for change only>","page":".report/design/today/<screen id>/index.html","picture":".report/design/today/<screen id>/today.png"}],"brief":{"rules":["<file read>"],"approved":["<approved work studied>"],"platform":"<the standard>"},"board":[{"source":"<web address or file>","note":"<what it teaches>"}],"screens":[{"id":"home","name":"Home","what":"<what it must show and do>","states":["full","empty"]}]}}
The engine refuses a look question to the owner while the brief or the board is empty.
