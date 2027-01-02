---
kind: fix
---
The planted chat press was timed to the end of typing and a Send check, and waited for a field that might sit hidden, so a press whose field showed at once could read slow or as a closed note and leave the chat-opens count at 0. The press is now timed to the moment the field shows, and waits for a shown field. `questions check chat-opens --why` also names the rule behind the newest press that did not count.
