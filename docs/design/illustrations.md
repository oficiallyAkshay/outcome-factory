# Release notes: words, pictures and walkthrough

How a release note is written, drawn and walked through. Every feature that changes what a user can do writes its note to this guide. The worked examples are the five pictures of the 0.12 to 0.20 notes (the What's new benchmark, owner 2026-12-12).

## The point

A note tells a user, in seconds, what they can now do, and shows them where. A note that does not say what the user gains is cut.

## Words

* A title of 2 to 6 words that names what the user can now do ("Ask about any outcome"), then one sentence on how and what they get.
* No App or Developers split. A change only a developer feels gets no note; it stays in the engineers' changelog.
* No note about What's new itself, and no repeats. Two notes about one feature become one note.
* No tag that every card would carry. "Added" is not shown; a tag shows only when it adds meaning (Fixed).

## Pictures

One idea per picture, drawn, never recorded. The agent picks the kind that shows the point best. These kinds have worked:

| Kind | Use it for | Example |
| -- | -- | -- |
| Pane skeleton | A part of the app the user opens | Done report; Chat tab |
| Diagram | A mapping or an idea | Tracker statuses wired into the four steps |
| Logo pair | Another product | Jira mark + Outcome Factory mark |

Rules:

1. **Skeleton, not screenshot.** Draw the app's real layout (head, tabs, columns, rows) and keep its real section headings and the few words the note is about. Every other word is a grey bar.
2. **Fidelity where it counts.** A pane skeleton has the parts the real pane has, in the same places: its head, its tabs with the current one marked, its main and side columns, the marks it uses (ticks, alert, timeline). It is not three bars in a box.
3. **No highlight boxes.** No rings, outlines or lit rectangles round the focus. The focus is what is drawn in colour, or how tight the drawing is.
4. **One accent.** Amber marks the one thing the note is about (a number, a wire, a tab). Everything else is the app's greys; status colours (green done, red missed) only where the app uses them.
5. **Room.** The drawing sits on the dot grid with space round it. A pane may bleed off one edge, as if the app goes on past it.
6. **Logos.** Another product's mark, a plain plus, and the Outcome Factory mark. No arrows, dashed links or labels between them.
7. **No terminal, no command line, no recording, no zoomed-out full screen.**
8. **Responsive.** The picture area keeps one shape and the drawing scales with the card's width. Text in a drawing stays readable at the smallest card.

### Worked examples

The five pictures of the benchmark, one file each in [illustrations/](illustrations/). The app draws them in `web/views/whatsnew-art.js` (the web app repository); these files are the same drawings on the card's picture area (16 by 9.6).

| Picture | Kind | What it shows |
| -- | -- | -- |
| [Done report](illustrations/done-report.svg) | Pane skeleton | The outcome pane on Overview: Missed, Done when with ticks, the Impact numbers in amber, the timeline; it bleeds off the bottom edge |
| [Chat tab](illustrations/chat-tab.svg) | Pane skeleton | The outcome pane on Chat (the amber tab): your question in your words, the answer as grey bars, the ticket it filed, the ask box |
| [Statuses](illustrations/statuses.svg) | Diagram | The tracker's statuses wired into the four steps; one wire, In Review to Needs you, is amber |
| [Jira](illustrations/jira.svg) | Logo pair | The Jira mark, a plain plus, the Outcome Factory mark |
| [GitHub](illustrations/github.svg) | Logo pair | The GitHub mark, a plain plus, the Outcome Factory mark |

![Done report](illustrations/done-report.svg)
![Chat tab](illustrations/chat-tab.svg)
![Statuses](illustrations/statuses.svg)
![Jira](illustrations/jira.svg)
![GitHub](illustrations/github.svg)

### The kept notes of 0.9, 0.21 to 0.31 and the app

Each kept note after the benchmark has its own picture, drawn to the same rules. Its rewrite in `scripts/note-rewrites.json` names the picture and the walkthrough steps. A control outside the app window (the menu bar) cannot be marked by a step: its note says `Steps: none, <where the control is>`, the sentence says the place, and the note has no walkthrough.

| Note | Picture | Kind | What it shows |
| -- | -- | -- | -- |
| 0.9 Stop work at an outcome | [Stop sign](illustrations/stop-sign.svg) | Pane skeleton | The graph with an amber sign on one card, and that card and the cards after it in the striped held zone |
| 0.21 Move and reorder cards | [Move cards](illustrations/move-cards.svg) | Pane skeleton | The graph with Move cards in amber and one card lifted as it is dragged |
| 0.22 Follow an update in one window | [Update window](illustrations/update-window.svg) | Pane skeleton | The update window: the mark, the version, and the download bar in amber |
| 0.24 See why a line waits | [Line waits](illustrations/line-waits.svg) | Pane skeleton | An outcome card with a muted Done when line, and its hover that says what it waits on |
| 0.24 Send a fault report | [Fault report](illustrations/fault-report.svg) | Pane skeleton | The Mac notification that asks to send one report, with Send in amber |
| 0.25 See what usage sharing sends | [Usage sharing](illustrations/usage-sharing.svg) | Pane skeleton | Settings, Updates and privacy: the kinds of data shared, your last share, See the exact data |
| 0.27 See when heat slows work | [Heat](illustrations/heat.svg) | Pane skeleton | The app bar: Slots 2 of 4, then Mac is hot in amber |
| 0.29 Select several graph cards | [Select cards](illustrations/select-cards.svg) | Pane skeleton | The graph with three selected cards and their lines in amber |
| 0.31 Add a note to a card | [Card note](illustrations/card-note.svg) | Pane skeleton | An outcome card with its short note under it in amber |
| App: Frame cards on the graph | [Frames](illustrations/frames.svg) | Pane skeleton | A named frame round three cards, its name in amber |
| App: Undo changes on the graph | [Undo](illustrations/undo.svg) | Pane skeleton | A frame back on the graph with its cards, and the Cmd and Z keys |
| App: See a proof's next check | `.github/notes/proof-next-check.svg` | Pane skeleton | The proof card of a Done when line: its check-ins, and Next check with its time in amber |

Cut instead of drawn: the 0.17 live impact note repeats the done report note (merged into it), and the 0.23 1Password note and the 0.24 work stream slots note are felt only by a developer (the app has no control for them).

## Page

* Notes grouped under the day they shipped and the versions in it ("Dec 12 · 0.12.0 to 0.20.0").
* Large cards, two across on a wide window, one on a narrow one; every card the same height.
* A card is the picture, the title, the sentence, the version and Show me.
* The header is the back link and "What's new" only.

## Walkthrough

* Show me opens the note's detail: the big picture, the version, the day, where it lives, the title, the sentence, "Show me in the app", and "n of N" with arrows.
* Show me in the app goes to the page, marks the real control and shows a small card beside it with the step, Skip and Next.
* A step that asks the user to do something moves on by itself when they do it (open an outcome, pick Stop sign, open Statuses). The user is never left on a step after doing it.

## Checks (a note merges when they pass)

The gate's `note` job (`scripts/note-check.mjs`) draws the pull request's note on the What's new page beside the five benchmark notes ([notes.json](illustrations/notes.json)), at three widths (1440, 1000 and 700 px wide), and fails it on any of these. No owner looks at it.

* every note has a title, a sentence, a picture and a walkthrough;
* no picture is a recording, a terminal or a raster screenshot of a whole screen;
* no outline or ring round a focus in a picture; one accent colour;
* the drawing leaves room on the dot grid (bleed on one edge only);
* text in a drawing is at least 10 px at the smallest card;
* no text runs past the edge of the shape it sits in, or past the edge of the picture on a side that does not bleed; the fault names the text;
* one amber mark: amber shapes and words that sit close together (within 60 units of the 640 wide picture) are one mark, and a second mark further off fails, counted as separate shapes or words and not as colours;
* at most 16 words drawn as text (the most any benchmark or kept picture draws): the real section headings and the few words the note is about, every other word a grey bar;
* every card in a row is the same height;
* each walkthrough step's control exists: its target marks a control in [app-controls.html](app-controls.html), the app's controls as the app draws them. A step that marks a new control adds that control there;
* each step that asks the user to do something (an action verb anywhere in its text: open, click, pick, press, select, tap, hover, hold, drag, write, choose or turn on, or a key combination such as Cmd+Z) has an `until` that names an action the app reports: `"click"` on a control the app reports a click on, or a part that shows once the action is done. An action with no part of its own (a text size, Cmd+Z, a Cmd+drag box, a dragged card, a kept note, a hovered line, Check now, Send report) marks the page, so its `until` is `[data-did~="<name>"]`. The list of actions is kept in [app-actions.json](app-actions.json), from the app's walkthrough; a step for a new action adds it there. A step that only tells says no ask ("A change takes effect at once", not "Your pick takes effect").

Back to the [plain-writing guide](../plain-writing.md)
