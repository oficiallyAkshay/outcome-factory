# Plain writing

How to write text that people read: a pull request note, a changelog line, a question to the owner, a doc page.
The style is close to ASD-STE100 Simplified Technical English, at about 80 percent strictness.

The gate checks the rules marked **checked** on every pull request note and its title (`scripts/plain-note.mjs`). A
failure names the rule it breaks.

## The rules

1. **One sentence** (checked for a note). A note says the new power in one sentence. Other text keeps one idea in
   each sentence.
2. **Short sentences** (checked: at most 25 words). Aim for about 20 words in a step and 25 in a description.
3. **Active voice** (checked). Say who does what: "The engine opens the pull request", not "The pull request is
   opened". Use the simple present tense.
4. **One name per thing** (not checked: a reviewer reads for it). Pick one word for each thing and keep it everywhere. Do not call one thing a "ticket",
   an "issue" and a "card" in turn.
5. **No jargon** (checked: the word list below). Use plain verbs and common words. Keep the articles (the, a). Use no
   phrasal verbs and no idioms. Ids, file names, numbers and commands stay as they are.
6. **Nothing private** (checked: the leak scan's words). Public text holds no personal name, e-mail address, path,
   machine detail or key. The leak scan (`scripts/leak-scan.mjs`) refuses the same words in a note as in a file.
7. **Says what changes** (checked for a note: a note made only of words that fit any change fails). A note says what
   a user can now do and names the thing it acts on: "Export a board as CSV", not "Improves your workflow.". The
   outcome review also fails a note that is vague in other words, and a motion that does not show the change.

8. **A title** (checked). A note has a title of 2 to 6 words that names what the user can now do: "Ask about any
   outcome". The note under it is one sentence on how and what they get.
9. **Not about What's new** (checked). No note or title is about What's new, the release notes or the notes feed
   themselves.
10. **No repeats** (checked against the latest notes feed). A title the feed already holds is refused. Two notes about
    one feature become one note.
11. **Felt by a user** (checked: code, a route, the API, a schema, the command line). A change only a developer feels
    gets no note: its pull request says `No note: <why>` and the change gets only its changelog entry, a file in `docs/changes/`. There is no App or
    Developers split, and no tag that every note would carry.

A feature's release note also follows the [release note guide](design/illustrations.md): its title, its sentence, its
drawn picture and its walkthrough.

## The jargon list

Write the plain word on the right.

| Not this | This |
| --- | --- |
| utilize, leverage | use |
| facilitate, enable | let, help |
| empower | let |
| streamline | make simpler |
| seamless, seamlessly | (leave it out) |
| robust | strong, safe |
| holistic | whole |
| synergy | (say what works together) |
| paradigm | way, model |
| cutting-edge, best-in-class, world-class | (leave it out) |
| e.g., i.e., etc. | for example, that is, (list them all) |

Back to the [README](../README.md)
