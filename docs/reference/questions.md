# questions

```bash
outcome-factory questions [--json] [--config <file>]
outcome-factory questions count --duplicates [--hours <n>] [--config <file>]
outcome-factory questions check presses [--why] [--config <file>]
outcome-factory questions check chat-opens [--why] [--config <file>]
outcome-factory questions check chat-replies [--why] [--log <file>] [--config <file>]
outcome-factory questions check pages [--why] [--config <file>]
```

## The open questions

`questions` prints one row for each open question, then the count as the last line. A row has the ticket, the round, the title, the number of tickets the question holds and its age in hours, with a tab between them. With none open it prints 0. `--json` prints `{ "questions": [...], "count": n }`.

It reads the running engine (`GET /api/questions?state=open`, all pages), else the board database. The list is read at the moment of the call and never kept, so it changes when a question is answered or closed. It changes nothing.

## Count


`questions count --duplicates` prints one number: how often one cause raised more than one question. The goal is 0. It reads the database and changes nothing. `--hours` is the window for the third part (default 24).

The number adds four parts. Each part is computed again from the stored questions and the steps that wait on them, not only read.

| Part | Adds |
| --- | --- |
| Open duplicates | Each open question beyond the first for one cause (same kind, key, class and choice labels). |
| Asked again after an answer | 1 for each cause that got more than one new question after an answer, inside the last `--hours`. |
| No stored cause | Each open question of the five kinds below that has no stored cause. |
| Rule not yet seen | 1 until one question asked since this rule first started stores a cause. |

## One cause, one question

A question stores a cause when the engine can read one: a kind and a key.

| Kind | Key |
| --- | --- |
| `break` | The repository and the error text, with only the run id taken out. |
| `hand step` | The exact list in `commands`. |
| `browser` | The missing-browser (or other machine fact) cause the agent named. |
| `blocker` | The id of the stopped blocker. |
| `billing` | The GitHub owner of the repository. The Actions budget is already one question for the account. |

A question with no key is never joined. A key is never made from the ids of the tickets that wait.

Before a ticket asks, the engine looks for an open question of another ticket with the same cause. The look and the ask are one step, so tickets that stop at once make one question. When there is one, the ticket joins it, also when it arrives long after the question opened. Two questions whose class or choice labels differ are never joined.

- One answer applies to every ticket the question holds. `GET /api/questions` lists them in `holds`, and the text posted to the tracker lists the ones known when it is posted.
- "Drop the blocker" takes the blocker off every waiting ticket the question holds.
- A new waiter behind a blocker you answered "Keep waiting" for, with the blocker unchanged, takes that answer and nothing is asked.
- After an answer, the first ticket that hits the same cause again asks one question and the others join it. A second ask on an unchanged state of one ticket is still refused.
- When the ticket that carries the question ends while others still wait, the first of them to run again asks one question and the rest join it.
- At each engine start, open questions with the same cause merge into the oldest. The others close with a note and their tickets join it. A second start changes nothing.

## Retry questions

```bash
outcome-factory questions count --retry [--terms] [--hours <n>] [--config <file>]
```

`--terms` prints each term with its count and, under it, one line for each step it counts: the ticket and step id, then why nothing answers it (the ticket's stage and intent, the step's state, the last handling). The last line is the total.

`questions count --retry` prints one number: whether the engine still waits on the owner to retry a failed step. The goal is 0. It reads the database and changes nothing. `--hours` is the window (default 24). A database it cannot read prints no number and exits 1.

It counts only records made since the engine first started with the retry rule. The engine stores that time once.

| Part | Adds |
| --- | --- |
| Failed step with no answer | Each failed step of the last `--hours` with no later retry, hold, pass, linked fix ticket, dated next run, or owner-class question of the class the step stored. A ticket that is done or cancelled and a Stop on the outbound screen do not count. A park in Backlog answers the failure. |
| Too many retries | Each ticket step retried more than `limits.unknownTries` times since it last passed, before a fix ticket or a wait. |
| Question on a failed step | Each question that is open, or was asked in the last `--hours`, on a failed step of no owner class. It is found from the step that holds the failure, whatever its choices say. |
| Rule not yet seen | 1 until one failed step has been retried by rule since the stored time. |

### At engine start

Each open question on a failed step closes when the class stored on the step (`failure.class`) is absent or `other`. The class is read from the step, not from the question: every failure question was stored as class `other`.

- The question closes with a `settled:<ticket>:<round>` note ("the engine retries this by rule now"), and the same words are posted on the ticket in the tracker.
- The step runs again as one try under the retry rule. Each ticket that joined the question runs again the same way.
- A question in an owner class (money, client data, brand, security, accounts, deletion, release, owner) stays open. So does a Stop on the outbound screen ("Let this change go out?").
- A step already retried `limits.unknownTries` times since it last passed is not run again: its question stays open for the fix path.
- A ticket in Canceled is not moved.
- A second start changes nothing. A stop halfway is finished at the next start. An answer that arrives for a closed round is kept as a note.

### Questions that ask only for a run again

At each engine start, an open question of class `other` that an agent asked, whose only call is to run the step again or to run a step on the engine machine, closes with a `settled:<ticket>:<round>` note. Its step runs again as one counted try: a `stepfail` entry is stored, so `questions count --retry` sees it. A question in an owner class, a pick, a screen stop, an approval, a cap or a watch stays open. A new such question is never posted (src/runner.mjs).

## Questions nothing needs

```bash
outcome-factory questions count --unneeded [--config <file>]
```

`questions count --unneeded` prints one number: how many open questions nothing needs, and how much of the closing pass is missing. The goal is 0. It reads the database and changes nothing. A database it cannot read prints no number and exits 1.

| Part | Adds |
| --- | --- |
| No stored need | Each open question with no stored need. |
| Need `ticket` named by a stop | Each open question of need `ticket` that a failed or blocked step, or an unstick marker, names. It has a better need to store. |
| Need is over | Each open question asked over 10 minutes ago whose need is over now (`needEnded`, the test the closing pass `settleUnneeded` uses). |
| Closed while needed | Each owner-class question closed with no answer in the last 24 hours (a `settled:<ticket>:<round>` note and no answer) whose need still holds. A question whose ticket another open question holds does not count. |
| Pass not seen | 1 when the closing pass did not run in the last 10 minutes, or no question asked since the pass first ran stores a need. |

The owner's classes are money, client data, brand, security, accounts, deletion, release and owner. With no open question and a working pass the number is 0.

## Presses of Open page

```bash
outcome-factory questions check presses [--why] [--config <file>]
```

Each press of Open page has a start record and an end record (`POST /api/questions/:ticket/:round/press`, `POST /api/presses/:id/end`, [api](../api.md)). `questions check presses` prints one number: the newest presses in a row that loaded. The goal is a number that only grows.

When `OF_ENGINE_ADDRESS` and `OF_ENGINE_TOKEN` are set, the command reads the live engine's report (`GET /api/presses`); when they are not, or the engine does not answer, it reads the store named by the config on its own machine.

| Press | Effect |
| --- | --- |
| Loaded | Adds 1. |
| Loaded, slower than 3 seconds | Adds nothing. One made while the page server was stopped counts when it took 10 seconds or less. |
| Reason, true (the page was removed, the server did not start, the engine is stopping) | Adds nothing and resets nothing. |
| Reason, false (the app showed a reason while the page is kept and the engine runs) | Resets to 0. |
| Failed | Resets to 0. |
| Start record with no end record after 15 seconds | Resets to 0. |

The engine closes a start record that has no end record after 15 seconds with its own end record (a closed tab, a reload, a restart or an error): loaded when the start record says the page answered, a reason when the start gave one, failed when the start never finished. The planted press puts its held test ticket back whenever a tracker pull closed or dropped it, and cuts a planted press that runs longer than 90 seconds. It prints 0 until the records hold one loaded press made while the page server was stopped and one loaded planted press from each of the three places: the Needs page, the graph and the answer sheet. A press whose new tab shows another title or address than the recorded ones counts as failed. It exits with an error and no number when it cannot read the store. It changes nothing. `--why` prints the number, one `missing:` line for each case still absent, then the 30 newest presses, each with its start, its end, its place, its outcome and the reason it counted, added nothing or reset. Run from a folder with no config file, it reads the config in the board's own config folder.

## The planted press

Each hour the engine presses Open page on a real card of its own planted test question, in a headless browser, by turns on the Needs page, in the graph and on the answer sheet. Once a day it stops the page server first. It runs one press at a time and never touches a real question: the planted question lives on a ticket of its own (`press-test`). With a connected tracker the planted ticket carries the tracker's source, so the tracker check accepts it and nothing is filed there. A planted press that cannot make its question or page is a test fault: `GET /api/presses` lists it under `testFaults`, it is no press on a kept page and it never resets the count.

## Chat opens

`questions check chat-opens` prints one number and nothing else: how many of the newest presses on Chat about this question, in a row, ended within 2 seconds with a working field (it takes text and Send can be pressed). It reads the records of `POST /api/chat-presses` and `POST /api/chat-presses/:id/end` and changes nothing. A store it cannot read prints no number and exits 1. With `OF_ENGINE_ADDRESS` and `OF_ENGINE_TOKEN` set it asks the live engine (`GET /api/chat-opens`) and reads no store of its own; otherwise it reads the store of the config, or the board's config folder when the current folder has none, and `--why` starts with a `store:` line that names the store and how many chat presses it holds.

| A press | Effect |
| --- | --- |
| Ready within 2 seconds | Adds 1. |
| Ready after 2 seconds | Adds nothing. |
| Failed, or no working field (planted) | Resets to 0. |
| The closed note on an open question | Resets to 0. A closed note on a question that is closed adds nothing. |
| A start with no end after 10 seconds | Resets to 0. A start younger than 10 seconds waits. |

It prints 0 until the good presses hold all three: a planted press from the Needs page, a planted press from the graph, and a planted press with the earlier messages held back 5 seconds (that press has 5 more seconds to end, since its field may wait for the messages). A real press from the app adds nothing and resets nothing: only planted presses move the number, and a real press that went bad is one line of its own in `--why` (`a real press that adds nothing to the count`). `--why` prints the number, then one line for each missing case (`missing: no ...`) and one for each failed press. Its first line after the missing cases is `last reset: <rule>: press <id> ...`, the rule that last set the count back to 0 and the press behind it (a press with no working field, the closed note on an open question, or a start with no end record after 10 seconds). A press that ended too late to count adds the line `the newest press that did not count was slow, so the count cannot rise: ...` with its time and limit. It also names the cause of a press that cannot run: `missing: no planted press has run yet` (the hourly job starts 90 seconds after the engine), `missing: the press browser: ...` (no Chrome or no puppeteer-core) and `missing: the app did not answer the press: ...`. A press from the Mac app is written by `POST /api/chat-presses` (start) and `POST /api/chat-presses/:id/end` with `place: mac`, stored in the engine store under `chat-press:`.

### The planted press

Every 15 minutes the engine drives a headless browser on the app (`chatPlant.url` in the config is optional and defaults to the engine's own page server, and `chatPlant: false` turns the job off; `chatPlant.chrome` and `chatPlant.selectors` are optional, and `puppeteer-core` is an optional dependency that install and update bring in; Chrome is found as the other browser jobs find it). It opens the closed planted question, moves to the open planted one with no reload, presses the chat button, types text and checks that Send turns on. It never sends. By turns it runs on a planted question and on a planted proof ([chats check opens](chats.md#opens)); the question runs on the Needs page and in the graph by turns, and one question run in four holds the earlier messages back 5 seconds. A failed press keeps a picture of the page. The planted questions are no tickets, show nowhere in the app lists and never reach a model. When Chrome or `puppeteer-core` is missing, the engine log says which, the press is recorded as failed, so the number stays 0 and `--why` shows it.

## Chat replies

Every message in a question's chat ends in a reply or a named failure. A message with no reply 90 seconds after it was stored is marked failed with the reason "no reply came within 90 seconds", so the app shows "The reply failed. Send again" for it. Send again (`{ "retry": id }` on `POST /api/questions/:ticket/chat`) sends the same text. A reply is stored only when it is non-empty text from the reply agent: an empty reply, or text that opens as an error, is a failure and never a reply.

`questions check chat-replies` prints one number and nothing else: the newest real messages in a row that got a reply. It reads the chat entries and the engine log and changes nothing. Planted questions are left out.

| A message | Effect |
| --- | --- |
| A reply within 30 seconds | Adds 1. |
| A reply after 30 seconds | Adds nothing. |
| One failure among the newest 10 messages | Adds nothing and resets nothing. |
| A second failure among the newest 10 messages | Resets to 0. |
| No reply and no failure mark after 90 seconds | Resets to 0. A younger message waits. |
| A reply stored on another question than its message | Resets to 0. |

The engine writes one log line for each fault of the reply agent or of a chat route: `<time> question-chat error <ticket> <message id, or - for a route> <text>`. The command reads the log (`--log <file>`, default `engine.log` beside the database, else `serve.log` of the service in the home folder, else the desktop app's `~/Library/Logs/Outcome Factory/engine.log`; the newest that exists). A line newer than the oldest counted message that no message shows as a named failure resets the count to 0. `--why` prints the number, then one line for each reset cause and each such log line. A store or a log it cannot read prints no number and exits 1, never 0.

## Kept pages open

`questions check pages` prints one number and nothing else: how many of the newest records of kept pages, in a row, loaded in a real Chrome. It reads the records and changes nothing. A store it cannot read, or a machine with no Chrome (the `CHROME` variable, else Chrome for Testing, else a Chrome or Chromium on the path), prints no number and exits 1.

Each kept page has one record: the page, its address, the time, loaded or not, and why not. The engine makes it when it starts for each kept page with no record, and then each minute, so a page kept since gets its record within a minute. It loads the address in a headless Chrome of its own, one at a time, closed after each load, and gives a load 20 seconds. The record is made once and never changed.

A page loaded when all of these hold:

- Every host part of the address is at most 63 characters of lower case letters, digits and inner hyphens.
- Chrome shows the page's own `<title>`.
- A page with a `<video>` reaches the playing state.
- A page with a link to a second local page opens that page and shows its title.

| A record | Effect |
| --- | --- |
| Loaded | Adds 1. |
| Not loaded | Resets to 0. |

It prints 0 while any kept page has no record, and until the loaded records hold two pages on one ticket and each of five cases: a page kept before the address change (a page kept when the engine first ran this rule), a title of 120 characters, a title with no Latin letter, a page with a video and a page with a link to a second local page. `--why` prints the number, then one line for each page with no record (`missing: no record ...`), one for each missing case (`missing: no ...`) and one for each failed record.

### The planted pages

The engine keeps five test pages on a planted ticket (`planted-pages`) for the cases real questions do not hold yet: an old page, a title of 120 characters, a title with no Latin letter, a page with a video and a page with a link. Their records count. The planted ticket is no ticket and shows nowhere in the app.

## Commands that run as they are pasted

The owner does not know where a repository lies on his machine, so each entry of `commands` must run as it is pasted in a new Terminal window. An agent's question goes back to it once when an entry has a blank to fill (`<your checkout>`, `/path/to/`), is words in place of a command, or works only inside a folder it does not name. A step that needs a folder gives it in full from `~`, uses `gh` with `-R owner/name`, or makes a new copy first. The check is `commandFaults` in `src/command-place.mjs`.

## Run the commands of a question

With `cards.commands` on, the owner's press on Run runs the commands of a question in the place the engine picked (`src/command-run.mjs`; the routes are in [../api.md](../api.md)). The settings file holds what the engine needs to place them, under `commands`, read on each call:

A command that cannot be undone (the place `undo`) is asked twice. The build gives `lost` and `kept` in plain words, and `copy: true` with a `check` of the fixed list when a copy is made first; without them the question goes back to the build. The first press runs only the steps before the first such command, then the card asks again with the engine's own line (`Loss: <kind>. Target: <target>.`; a loss whose target the engine cannot name is `nowhere`). A press with `confirm: true` on that asking card runs the copy check, then that one command and the steps after it up to the next such command, and is good for 10 minutes. A restart, a changed list or a failed step asks again. The card shows the safe button first, and Command and Enter does not start the loss.

| Setting | What it is |
|---|---|
| `machines` | Another Mac by name: `{ url, tokenEnv }` or `{ url, keychain: "service:account" }`. This is the receiver the engine already has for its jobs, with the same token. A Mac with no entry has no receiver: its card keeps Copy. |
| `folders` | The folders a command may run in, by the name a card gives. |
| `repos` | The scripts a command may run: `{ commit, files }` for each repository. The commit is part of the fingerprint. |
| `idleMinutes` | How long a step may print nothing before it fails. 10 by default. |

One command is one step. The run stops at the first step that fails and keeps its output; the same press again starts from that step. A step that prints nothing for 10 minutes, or asks for input, fails with that reason. The output is cleaned of secrets before it is stored, and a command sees no variable of the engine or the board. The npm setup uses the same step runner (`src/step-run.mjs`).

## A stopped change

When the outbound screen stops a change, its question says in plain words what the change does, why it needs a yes and what each answer does for it. The words come from the build's own summary; with none, the question says only how many files and lines the stopped part holds, and never guesses. A protected path reads: this folder holds the engine's settings, so a change to it needs your yes, and nothing private was found.

The stopped lines are not in the text. They are in the question's `code` field: each file with its path and its lines in order, each with its sign (`added` or `removed`), whether only an earlier commit holds it, and its whole text. A line shaped like a key, or one that holds a private word, is never in the field: it is marked `hidden`. The text ends with how many lines are in the app, so a tracker post shows the plain words alone. See [the API](../api.md).
