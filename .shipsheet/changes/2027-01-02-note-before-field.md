---
kind: fix
---
A planted chat press on the open question no longer ends as "the closed note on an open question" when the other object's closed note is still in the page when the field has not yet shown. The press now keeps waiting for the field and counts it, so one stray note no longer resets the chat-opens count to 0. `--why` names the reset rule of the newest press that did not count.
