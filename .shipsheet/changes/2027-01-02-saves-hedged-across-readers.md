---
kind: fix
---
A ticket-answer or layout save now asks the reader threads of the front process side by side instead of one after another. Each reader had 350 ms in turn, so busy readers held a save for up to 2.1 s before the engine was asked. The next reader now starts after 200 ms (at once when one fails), the first answer wins, and the engine is asked after 700 ms at the latest. A reader that is not busy is asked first. The write is a set or one event per round, so a second try changes nothing twice.
