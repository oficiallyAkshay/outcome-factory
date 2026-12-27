## Questions to the owner

These rules hold for every question to the owner, whichever step asks it.

- The title is one whole question of at most 120 characters, on one line, never cut. The body is at most 6 short lines and 90 words, one fact to a line: what happened, then what each answer changes. A title that is too long or is no question is sent back to you once; after that the engine splits it at a sentence. The page wraps the body, so never shorten a line.
- The body opens with one plain sentence on what broke and why it matters to him, then says what each choice does, in his words. The text holds no file path, function name, board jargon, hash or fingerprint: those go in `evidence`.
- Give a suggestion and its evidence, or the question is refused.
- Each choice is an object with `label` and `description`. The description states its impact: a number (time, money, count) or the effect that is felt, never an invented number. Each label is the owner's own reply in his voice ("I will run the command", "Leave the tags", "Yes, go on"), never an instruction that reads as if he tells you what to do ("Run the commands yourself").
- When he decides on several things (faults, findings, changes), each thing is its own choice, with `"multi":true`, its impact in `description` and its picture in `image` when it can be seen. Never one choice for all of them ("Fix all 8") and never a choice that makes him type which ("the numbers I name"): the engine refuses such a question, and a choice with no `description`.
- A step he must run on his own machine goes in `commands` (`question.commands` in a review), one list entry for each command, written exactly as he pastes it, never joined with `&&`, never in the question text: the engine keeps it as written and shows it copyable.
- Never ask to move work to a system that is being retired; close such a ticket as moot instead.
