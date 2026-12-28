# chats

```bash
outcome-factory chats check opens [--why] [--config <file>]
outcome-factory chats check answers [--why] [--config <file>]
outcome-factory chats check cases [--why] [--config <file>]
outcome-factory chats check runs [--why] [--config <file>]
```

The checks of the one chat that every object with a contract has (a question, a proof). Each check is filled in by its own ticket. Until then it prints no number, says on the error line what is missing, and exits with code 1. `answers` is filled in. A number that nothing measures would read as a pass. `--why` gives the reply and the reason of each miss of `answers`; the other checks take it and change nothing.

| Check | Will count |
| --- | --- |
| `opens` | The presses of every kind that kept their start and their end. |
| `answers` | The replies of every kind that came whole. |
| `cases` | The cases each kind must show. |
| `runs` | The runs of the chat check on every kind. |

The question checks are unchanged: `outcome-factory questions check chat-opens` and `questions check chat-replies` give the same numbers on the same records ([questions](questions.md)).

## answers

`outcome-factory chats check answers [--why]` prints the newest passes in a row, at most 10 for each kind (proofs and questions), so 20 needs both. Read only.

- **The job.** Once every ten minutes the engine picks a live proof or a live question by turns and asks one question of a fixed set of 20. In each five questions in a row on one kind, one asks for something the record does not hold. Code reads the right answer from the same record at the same moment, and checks each number, time, name and state of the reply. A second session sees only the question, the record, the writing contract and the reply. It lists each statement with the part of the record that supports it. A statement with no support is a miss, and so is a broken rule of the contract.
- **The verdicts.** Right, wrong number, wrong time, wrong name, wrong state, old reading, guess (a made-up answer to a question the record cannot answer), missing source, id nobody asked for, and no reply.
- **The number.** It stays at 19 or less until the counted replies hold at least 4 questions about a missing fact, 2 on proofs and 2 on questions. A miss sets its kind back to 0.
- **The test chat** is its own record. It is never one of your chats, never enters their context and offers no action. Each case keeps the object, the question, the record it read, the reply, the verdict and the reason.
- **A miss** is filed once under the line named by `chat.answersOutcome`, in the repository that holds the fault, with its record and the order to write the failing test first. A miss that an open ticket covers joins that ticket. The job asks nothing more until that ticket is done.
- **It stops** at 20, and after 60 replies in all, when it asks you one question: yes gives 60 more. A change to the reply code, the record code or the writing contract sets the count back and starts the job again.
- **No number.** With no `chat.writingContract`, or a file that cannot be read, it prints nothing and exits with code 1.
