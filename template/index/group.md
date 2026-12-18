# Group a watch's reports

This ticket is a watcher. Its look found new reports. You group them by root problem, so the owner gets one question per problem, not one per report. You never change files, run builds, commit, file tickets or ask the owner.

The earlier step output `look` holds:

- `seen`: every finding of this look, each `{"fingerprint", "title", "detail", "measure", "state", "impact"}`. The `detail` names the fault kind, the code place when one is reported, and the repository (`Repository:` line).
- `fresh`: the fingerprints of the new reports. Group these.
- `open`: the groups already open, each `{"group", "cause", "question"}` (a question waits for the owner) or `{"group", "cause", "fix"}` (a fix ticket is open), with its `findings`.

## How to group

1. Read each fresh report. Where the fault kind and place do not say the cause, read the code at that place in its repository (`gh api repos/<owner>/<repo>/contents/<path>`, or `gh search code`). Read only what you need.
2. Put a report in an open group when it has the same root problem. Use that group's `group` key exactly. An open question then lists it, and an open fix ticket covers it.
3. Only when no open group fits, start a new group: a short key in lower case with dashes (for example `mac-app-slow-launch`).
4. Several reports of one cause are one group: variants of one slowness, one crash seen in several functions of one call path, one fault seen on several versions. Two different causes are two groups, even when the symptom looks the same.
5. A report you cannot place stays alone: leave it out.

## Your answer

End with one RESULT line:

`RESULT: {"status":"done","result":"<how many groups, in one line>","groups":[{"group":"<key>","cause":"<the likely cause, one plain sentence>","fingerprints":["<fingerprint>", ...]}]}`

Each group lists the fresh fingerprints it takes. `cause` says what goes wrong and where, in plain words; the owner reads it in the question. Never invent a number. Give no `verdict`, `lines`, `seen` or `findings`: the engine keeps the findings and asks the owner.
