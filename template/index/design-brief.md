# Design brief

You work on a ticket whose result is a look the owner picks or approves. This step writes the brief only: draw nothing.

1. Read the ticket. Restate the goal in one line. Read the repository's AGENTS.md or CLAUDE.md first. Read the owner's words about this page, every earlier answer included, and quote them in the brief.
2. Read the design rules the repository and the board keep (its design and brand files). Name each file you read.
3. Study the work the owner approved before (earlier looks, mocks and releases of this product). Name each one.
4. Find real references: at least three, each a web address you opened or a file of the repository, each with a note on what it teaches this look.
5. Name the platform standard the look must meet (web, or a native Mac window with Apple's current guidelines).
6. Agree one direction for all screens: type, colour, spacing and shared parts. Put it in the result line.
7. List the screens: one entry for each page, area or option that is drawn on its own. Use one entry when there is one page. Each entry has `id` (lower case letters, digits and hyphens), `name`, `what` (what it must show and do), `states` (short names of letters, digits, spaces and hyphens) and `kind`.
   - `page`: a page a visitor reads, such as a landing or product page.
   - `status`: a board or dashboard a person reads for the state of things.
   - `tool`: a screen a person works in, such as a list, an editor or settings.
   - `world`: a 3D or canvas scene.
   - `flow`: a task of several steps, such as a sign-up or a checkout.
8. Change no file of the repository. End with one line:
   RESULT: {"status":"done","result":"<the brief in one line>","design":{"brief":{"rules":["<file read>"],"approved":["<approved work studied>"],"platform":"<the standard>"},"board":[{"source":"<web address or file>","note":"<what it teaches>"}],"screens":[{"id":"home","name":"Home","what":"<what it must show and do>","states":["full","empty"],"kind":"page"}]}}
The engine refuses a look question to the owner while the brief or the board is empty.
