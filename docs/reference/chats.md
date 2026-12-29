# chats

```bash
outcome-factory chats check opens [--why] [--config <file>]
outcome-factory chats check answers [--why] [--config <file>]
outcome-factory chats check cases [--why] [--config <file>]
outcome-factory chats check runs [--why] [--config <file>]
```

The checks of the one chat that every object with a contract has (a question, a proof). Each check is filled in by its own ticket. Until then it prints no number, says on the error line what is missing, and exits with code 1. `opens`, `answers` and `cases` are filled in. A number that nothing measures would read as a pass. `--why` gives the reply and the reason of each miss of `answers`; the other checks take it and change nothing.

| Check | Will count |
| --- | --- |
| `opens` | The presses of every kind that kept their start and their end. Filled in. |
| `answers` | The replies of every kind that came whole. |
| `cases` | The listed cases with no passing test in a place they must run. Filled in. |
| `runs` | The runs of the chat check on every kind. |

The question checks are unchanged: `outcome-factory questions check chat-opens` and `questions check chat-replies` give the same numbers on the same records ([questions](questions.md)).

## opens

`outcome-factory chats check opens [--why]` prints twice the smaller of two runs: the newest good presses in a row on proofs, and on questions. It is 0 until both kinds have a run, so presses on questions only give 0. Read only. It reads the records of every kind (`chats-press:`, written by `POST /api/chat-presses` and its end); `questions check chat-opens` reads its own records and is unchanged.

| A press | Effect on its kind's run |
| --- | --- |
| A working field within 2 seconds | Adds 1. |
| A working field after 2 seconds | Adds nothing. |
| Failed, no field, or no end after 10 seconds | Sets the run to 0. |
| The closed note on an open object | Sets the run to 0. |
| The closed note on a closed object | Adds nothing and sets nothing back. |
| Left early: the owner closed or left before 10 seconds with no working field yet (end `left`) | Adds nothing and sets nothing back. |
| A test press: on `press-test` or `planted-pages`, or sent with `test: true` or a `session` of `run` or `review` | Stored. Adds nothing, sets nothing back and files no ticket. |

- **The panel.** A press carries the version of the panel (`version`). Only presses of the newest version count: a change of the panel's code sets both runs back to 0.
- **A real press** ends with `field: { enabled, focused }`: the field must be enabled and have the focus, and no typed text is needed. A planted press always types.
- **The planted press** runs every 15 minutes, by turns on a planted open proof and a planted open question. Of each four on one kind, one holds the earlier messages back 5 seconds and a different one comes from the closed planted object to the open one with no reload. The planted objects show in no list and never reach a model. A failed one keeps a picture of the page (`state/chat-press` beside the database).
- **`--why`** names each press that set a run back and its cause, and each kind that has no planted press yet.
- **A miss** is filed once under the line named by `chat.opensOutcome` (with `chat.opensLine`; with none, nothing is filed), in the repository `chat.opensRepo` names, else the one of the answers check, with its record and the order to write the failing test first. A miss that an open ticket covers (same kind, place and cause) joins that ticket.
- **No number.** A store it cannot read prints nothing and exits with code 1.

## answers

`outcome-factory chats check answers [--why]` prints the newest passes in a row, at most 10 for each kind (proofs and questions), so 20 needs both. Read only.

- **The job.** Once every ten minutes the engine picks a live proof or a live question by turns and asks one question of a fixed set of 20. In each five questions in a row on one kind, one asks for something the record does not hold. Code reads the right answer from the same record at the same moment, and checks each number, time, name and state of the reply. A second session sees only the question, the record, the writing contract and the reply. It lists each statement with the part of the record that supports it. A statement with no support is a miss, and so is a broken rule of the contract.
- **The verdicts.** Right, wrong number, wrong time, wrong name, wrong state, old reading, guess (a made-up answer to a question the record cannot answer), missing source, id nobody asked for, and no reply.
- **The number.** It stays at 19 or less until the counted replies hold at least 4 questions about a missing fact, 2 on proofs and 2 on questions. A miss sets its kind back to 0.
- **The test chat** is its own record. It is never one of your chats, never enters their context and offers no action. Each case keeps the object, the question, the record it read, the reply, the verdict and the reason.
- **A miss** is filed once under the line named by `chat.answersOutcome`, in the repository that holds the fault, with its record and the order to write the failing test first. A miss that an open ticket covers joins that ticket. The job asks nothing more until that ticket is done.
- **It stops** at 20, and after 60 replies in all, when it asks you one question: yes gives 60 more. A change to the reply code, the record code or the writing contract sets the count back and starts the job again.
- **No number.** With no `chat.writingContract`, or a file that cannot be read, it prints nothing and exits with code 1.

## cases

`outcome-factory chats check cases [--why]` prints the number of listed cases with no test, a skipped test or a failed test in any place they must run. Each case and place that fails adds 1. `--why` names each one. Read only.

- **The list** is the one the app keeps: each case key in the result file, with the places of its rows except `dom` (the in-process run the app adds to every case). A file with no case gives no number.
- **The app repository** is `chat.cases.repo` (default: the engine repository's name with `-web`, under the same owner), the engine repository `chat.cases.engineRepo` (default: this one), the workflow `chat.cases.workflow` (default `chat-cases.yml`). No setting is needed.
- **The result file** is the artifact `chat-results` (`chat-results.json`) of the newest finished run of that workflow on main of the app's repository: `{ "commits": { "app": "<commit>", "engine": "<commit>" }, "rows": [{ "key": "<case>", "place": "<place>", "result": "pass|skipped|fail" }] }`. The two commits are the ones the run tested.
- **No number, exit code 1** when there is no run, the run is older than 2 days, the file cannot be read, the list is empty, or a file with chat in its path changed on main of the app or of the engine since the commit it tested.
