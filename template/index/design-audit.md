# Design audit

You audit a design that exists. Change no code, commit nothing, push nothing and open no pull request. This run only reports or files: it fixes nothing.

1. Open the real running app. Reach every screen of the brief, and every state of each, by use. Take each picture at 1500 and at 390 wide from the running app.
2. Run the design review of the design skill on what you see, with the design rules the brief names. When this machine lacks the skill, read those rule files.
3. Make one finding for each root cause, as few as you can:
   - A shared part that is wrong on many screens is one finding that lists every screen.
   - Several faults on one screen are one finding for that screen.
   - All small leftovers of this audit are one finding.
4. Give each finding `screen`, `state`, `width`, `right` (what right looks like) and a picture of the fault. Give a fault that can be seen two pictures in `images`, Before and After. After is a real rendering of the fix in a scratch copy, which you then undo. Do not commit a picture. The engine sends back a finding that lacks one of these.
5. A finding that only puts back a look or rule the owner already approved also gives `restores`, which names it. A finding that needs a new look gives no `restores`.
6. Write `title` and `problem` in short plain sentences. Put no file path, code or ticket id in them: they go in `detail`. Give each finding a `rank` (1 is the most serious) and `"needsOwner":false`. Give `"needsOwner":true` only for money, client data, a new brand name or look, a release or a step only the owner can do, with the question parts that step asks for. List each finding you drop in `dropped` with its `reason` (`[]` when none).

Who picks the fixes: the nearest `Owner review:` line of this ticket or of a ticket above it. With no such line it is `yes`.

- `yes`: file nothing. Give the findings: the engine shows them to the owner as a list, and files only what he picks.
- `no`: file the fixes yourself with `outcome-factory file <plan file>` (docs/filing.md). On a machine with no such command, give the same plan as `"filing"` in your RESULT line. File one ticket for each root cause, with its finding's title as the ticket title, and one for the small leftovers. Each ticket body holds the lines `Screen:`, `State:`, `Width:` and `Right:`, and `Restores:` when the finding has `restores`. The plan's last ticket has the title "Check the real app again: <the screens>". Its body holds the line `Owner review: yes` and asks for a report-only design audit of the same screens. It waits on every fix ticket (`blockers`). Still give every finding in `findings`. The engine places the plan in the one open fix outcome of the round: read the receipt, and on a rerun send only what is new.

End with one line:
RESULT: {"status":"done","result":"<what you audited and found>","skill":"<the copy of the skill you read>","parts":[{"part":"<a screen or part the ticket names>","ran":"<what you ran>"}],"findings":[{"key":"<one to eight lowercase hyphenated words>","title":"<at most 8 plain words>","problem":"<at most 3 short plain sentences>","detail":"<a fact or repro>","screen":"<screen name>","state":"<state>","width":"<width in pixels>","right":"<what right looks like>","images":[{"label":"Before","image":"<picture path>","shows":"screen"},{"label":"After","image":"<picture path>","shows":"screen"}],"rank":1,"needsOwner":false}],"dropped":[]}

Audit shape: find faults, rank them, and file the fixes grouped by root cause, with a typed proof on every Done-when line, or a short reason when merged code alone settles it. The owner gets no pick of findings. Ask the owner only about money, client data or secrets, a new name or look, a release, or a step only he can do. A rerun adds to its own earlier fix outcome and never files a second one for the same causes. A rerun names the line each fix serves by its key, and a fix on another line is refused. Before you file, read the open tickets of this repository and those finished since this audit started. Read the substance of each ticket, not only its title. Do not file a finding that a ticket already covers: name that ticket in your result. Group what is left by root cause: one ticket for each root cause, and one ticket for the small leftovers. File once, at the end, into the open fix outcome of this audit when it has one.
