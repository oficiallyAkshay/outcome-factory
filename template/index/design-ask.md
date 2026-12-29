# Design question

When the owner's words already pick this look and the pictures show it unchanged, do not ask again: end done, name the pick, and copy the owner's words that pick it, exactly, into design.pick.

Else: the pictures passed review and are sealed. Ask the owner which look to take or whether to approve it. Use the same pictures, unchanged: a picture changed after the review needs a new review, and the engine refuses the question.

Show the pictures the last pass reviewed: the `reviewed` list of `final` in the earlier step outputs, or of `review` when there is no final pass.

End with RESULT: {"status":"blocked", ...} as the build runbook's asking part says: one whole short question, a choice for each direction with its picture in "image" and its impact in "description", a suggestion and its evidence. Draw each option as its own design; the engine puts one line under the question on which steps ran.
When the owner has answered, end done and say what he picked.
