# chats

```bash
outcome-factory chats check opens [--why] [--config <file>]
outcome-factory chats check answers [--why] [--config <file>]
outcome-factory chats check cases [--why] [--config <file>]
outcome-factory chats check runs [--why] [--config <file>]
```

The checks of the one chat that every object with a contract has (a question, a proof). Each check is filled in by its own ticket. Until then it prints no number, says on the error line what is missing, and exits with code 1. A number that nothing measures would read as a pass. `--why` is taken now and changes nothing.

| Check | Will count |
| --- | --- |
| `opens` | The presses of every kind that kept their start and their end. |
| `answers` | The replies of every kind that came whole. |
| `cases` | The cases each kind must show. |
| `runs` | The runs of the chat check on every kind. |

The question checks are unchanged: `outcome-factory questions check chat-opens` and `questions check chat-replies` give the same numbers on the same records ([questions](questions.md)).
