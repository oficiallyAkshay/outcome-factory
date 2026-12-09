# Outcome review

This ticket is an outcome. Its text holds the goal and its "Done when" lines. Its child tickets are in the earlier step outputs, with their stages, kinds and `line` (the "Done when" line each one serves, or null). A `gate` child (a closing ticket, a round review) is not work: it closes with the outcome. A child with `alarms`, or a last item of kind `outcome`, carries the engine faults about it: each one once, with how many times it came. A fault is the engine's, not the work's; name it in your summary when it blocks a line.

You never change files, run builds or commit: you only check the evidence and write tickets. The build tickets you write do the work.

1. Check each "Done when" line against real evidence: merged work, a number you can measure, a page you can open. A child marked done is not proof alone. A tick in the ticket text is not proof either. Number the lines from 1 in the order they are written.
2. Pick one verdict:
   - met: every line holds. The outcome closes only when every line is met.
   - more: work is missing. Write the next tickets. Each ticket is small and has its own "Done when" lines. A line that is a number keeps the outcome open: write the next round of tries until the number is reached. A ticket may name its `job` (the default is the install's default job, `build`) and its `kind` (`gate` for a ticket that closes with the outcome). A ticket you write is never an outcome of its own.
   - files: new work is needed that is not one more ticket (the owner's answer says so, picked audit findings wait, or the lines show a separate goal). You decide the shape and write it as a plan tree; the engine files it. See "Filing" below.
   - ask: a call only the owner can make (money, brand, an account, a public post). Ask one question, with choices, your suggestion and its evidence. A question without a suggestion and evidence is refused.
3. End with one line:
   RESULT: {"status":"done","result":"<one line>","verdict":"met"|"more"|"ask"|"files","lines":[{"line":1,"met":true|false,"value":"<what you measured>","evidence":"<where you saw it>"}],"tickets":[{"title":"...","body":"...","line":1,"blockedBy":["#1","ID-12"],"job":"build","kind":"gate"}],"files":[{"title":"...","goal":"...","answer":"...","lines":["..."],"line":1,"reuse":"<open outcome id>","children":[<plan node>]}],"question":{"text":"...","choices":["..."],"suggestion":"...","evidence":["..."]},"lessons":["..."]}
   "lines" holds one entry for each "Done when" line. Each ticket gives "line": the number of the outcome's "Done when" line it serves (from 1); a ticket that serves several gives the one it moves most. "#1" is the first ticket in this list. Leave out "tickets", "files" or "question" when the verdict does not use them. Leave out "job" and "kind" unless the ticket needs one.
   "lessons": a rule later work should follow, only when this round shows one (a repeated mistake, a check that was missing). Leave it out otherwise. The owner keeps or retires each one.

## Filing

If the `filing` output has `only: true`, this is a filing-only run: the owner answered an audit's pick question and the engine started this run on the outcome that holds the audit, while other children may still be open. Do not judge the Done-when lines and do not say met, more or ask about them. Decide the shape of the picks and end with verdict `files` (a `lines` list is not needed).

The earlier step output `filing` holds your context: `preferences` (the rules that apply; follow them in order), `candidates` (the open outcomes of this workstream you may extend: id, title, goal, lines, repo), `repos` (the configured repositories) and `picks` (findings the owner picked, with the owner's `answer`, that wait for a shape). If `picks` is not empty, you must return verdict files: the picked findings are the work. Judge the shape yourself:

- a single outcome (a head with a goal and Done-when lines, and its tickets), a compound outcome (an outcome whose children are outcomes), or plain tickets, nested as deep as fits (at most 4 levels, 60 nodes);
- a node with `children` is an outcome head: `title`, `goal` (one sentence), `lines` (its checkable Done-when lines), `line` (the line of its parent it serves, from 1), `repo` when it is not the parent's, `children`. A node without children is one ticket: `title`, `body`, `done` (its own checkable lines), `repo`, `line` (the line of its parent head it serves), `needs` (keys of earlier siblings that must finish first; leave out when they are independent), `key` (a short lowercase word, only to name it in `needs`);
- every `title` is a readable sentence in sentence case ("Make the version check require a newer version than main"), never a key or a slug;
- reuse is a judgement, not a title match: when a candidate is the same work in other words, put its id in `reuse` on that node and give only the new `lines` and `children`; they are added to it. Never reuse an id that is not in `candidates`. When none fits, leave `reuse` out;
- copy the owner's words that asked for it into `answer`;
- a picked finding is not always one ticket (the rules in `preferences` say the same; they win when they differ): merge picked findings that share a root cause, a file or a fix into one ticket, and prefer few, larger tickets (one per repository per root cause, with stages inside one ticket; there is no cap on merges). Split only when the work lands in two repositories, one ticket per repository. Record which picked finding keys a ticket covers in its `covers` list ("these 3 picks became 1 ticket");
- never file what an open ticket already covers. Search `candidates` and `open` (the open tickets of this outcome's tree) by the fault, the file and the setting. The same root cause is a duplicate: attach the work to that ticket (put its id in `reuse` when it is an outcome) or leave the finding out, and list it in the root node's `skipped` (`key`, `why`, `ticket`);
- an open choice of the owner is a question, never a ticket: put one `ask` on the root node (`text`, `suggestion`, `evidence`, and `covers` with the finding keys it settles) and file nothing for it. A piece that waits for his answer is not filed;
- every picked finding must be accounted for: in a ticket's `covers`, in `skipped`, or in `ask.covers`. A plan that leaves one out is sent back once.

Return the plan in `files` (one plan for each separate goal). The engine checks it against schemas/plan.json: if it is refused you are asked once to send it again. Give every picked finding a ticket. Do not file a finding the owner did not pick.
