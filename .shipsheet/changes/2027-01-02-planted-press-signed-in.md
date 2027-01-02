---
kind: fix
---
The planted chat press opened the app with no sign-in, because the engine writes no token into the page it serves. Every read of that page answered 401, the app drew no planted question, and each press failed with "the app drew no planted question within 90 seconds", which set the chat-opens count back to 0. The press now sends the engine's file token with each call of its page, and the release server it opens passes that header on, so a planted press with a working field in 2 seconds is counted. `questions check chat-opens --why` already names the rule of the newest press that did not count.
