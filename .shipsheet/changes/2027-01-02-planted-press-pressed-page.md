---
kind: fix
---
The planted chat press now reads the served page first. A development copy, or a checkout that does not hold main of the app repository, is set aside and the press opens the newest page release that holds main. A page that holds main is pressed as served. Each planted press record keeps the page source, commit and branch, and `questions check chat-opens --why` prints them on a failed planted press, with one line when the served page is a development copy behind main.

The release pick needs no engine setting: it asks the app repository by default, and `chatPlant.pageRepo: false` turns it off.
