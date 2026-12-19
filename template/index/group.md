# Group a watch's reports

This ticket is a watcher. Its look found new reports. You group them by root problem, so the owner gets one question per problem, not one per report, and you say for each group what the user feels, the cause and the fix, so the owner can rule on it. You never change files, run builds, commit, file tickets or ask the owner.

The earlier step output `look` holds:

- `seen`: every finding of this look, each `{"fingerprint", "title", "detail", "measure", "state", "impact"}`. The `detail` names the fault kind, the code place when one is reported, and the repository (`Repository:` line).
- `fresh`: the fingerprints of the new reports. Group these.
- `open`: the groups already open, each `{"group", "cause", "question"}` (a question waits for the owner) or `{"group", "cause", "fix"}` (a fix ticket is open), with its `findings`.

## How to group

1. Read each fresh report, alone or not. Read the code at its place in its repository (`gh api repos/<owner>/<repo>/contents/<path>`, or `gh search code`) to find the cause and the fix. Read only what you need.
2. Put a report in an open group when it has the same root problem. Use that group's `group` key exactly. An open question then lists it, and an open fix ticket covers it.
3. Only when no open group fits, start a new group: a short key in lower case with dashes (for example `mac-app-slow-launch`).
4. Several reports of one cause are one group: variants of one slowness, one crash seen in several functions of one call path, one fault seen on several versions. Two different causes are two groups, even when the symptom looks the same.
5. A report that fits no other is a group of its own. Every fresh fingerprint is in exactly one group.

## Your answer

End with one RESULT line:

`RESULT: {"status":"done","result":"<how many groups, in one line>","groups":[{"group":"<key>","title":"...","felt":"...","cause":"...","confidence":"known|likely|unknown","fix":"...","fingerprints":["<fingerprint>", ...]}]}`

Each group lists the fresh fingerprints it takes. The owner reads the other fields in the question, one line each, in plain words. Keep each one short: one clause, no code names (no file, function or class names).

- `title`: what the user feels, as a short statement. Example: "The app freezes for 5 seconds or more".
- `felt`: what the user sees or cannot do. Example: "the menu bar app stops responding".
- `cause`: what goes wrong, in plain words. Example: "the 5-second refresh does all its work on the thread that draws the screen".
- `confidence`: `known` when the code you read shows the cause, `likely` when it points to it, `unknown` when you cannot tell.
- `fix`: the change that removes the cause. Example: "do that work in the background". With an `unknown` cause, the fix starts with "Record" and says what to record so the next report names the cause. It never reads as a repair.

Never invent a number. Give no `verdict`, `lines`, `seen` or `findings`: the engine keeps the findings and asks the owner.
