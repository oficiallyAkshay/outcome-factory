---
kind: fix
---
The chat-opens count no longer resets on a real press from the app. Only planted presses move the number; a real press that failed or never ended is listed in `--why` as a line that adds nothing to the count. Before, one stray real press held the count at 0 for every later good planted press. `--why` still names the reset rule of the newest planted press that did not count.
