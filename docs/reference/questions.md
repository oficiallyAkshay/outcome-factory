# questions

```bash
outcome-factory questions count --duplicates [--hours <n>] [--config <file>]
```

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
outcome-factory questions count --retry [--hours <n>] [--config <file>]
```

`questions count --retry` prints one number: whether the engine still waits on the owner to retry a failed step. The goal is 0. It reads the database and changes nothing. `--hours` is the window (default 24). A database it cannot read prints no number and exits 1.

It counts only records made since the engine first started with the retry rule. The engine stores that time once.

| Part | Adds |
| --- | --- |
| Failed step with no answer | Each failed step of the last `--hours` with no later retry, pass, linked fix ticket, dated next run, or owner-class question of the class the step stored. A ticket a person cancelled and a Stop on the outbound screen do not count. |
| Too many retries | Each ticket step retried more than `limits.unknownTries` times before a fix ticket or a wait. |
| Question on a failed step | Each question that is open, or was asked in the last `--hours`, on a failed step of no owner class. It is found from the step that holds the failure, whatever its choices say. |
| Rule not yet seen | 1 until one failed step has been retried by rule since the stored time. |

### At engine start

Each open question on a failed step closes when the class stored on the step (`failure.class`) is absent or `other`. The class is read from the step, not from the question: every failure question was stored as class `other`.

- The question closes with a `settled:<ticket>:<round>` note ("the engine retries this by rule now"), and the same words are posted on the ticket in the tracker.
- The step runs again as one try under the retry rule. Each ticket that joined the question runs again the same way.
- A question in an owner class (money, client data, brand, security, accounts, deletion, release, owner) stays open. So does a Stop on the outbound screen ("Let this change go out?").
- A ticket in Canceled is not moved.
- A second start changes nothing. A stop halfway is finished at the next start. An answer that arrives for a closed round is kept as a note.
