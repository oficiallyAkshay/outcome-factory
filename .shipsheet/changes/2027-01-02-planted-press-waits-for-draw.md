---
kind: fix
---
The planted chat press now waits up to 90 seconds for the app to draw the planted question before it clicks, opens a Needs question by its address, and loads the page without waiting for a quiet network. Before, it clicked the moment the page loaded, found no element on every press, and held the `questions check chat-opens` count at 0. The graph place still draws no planted question in the app, so its presses fail with a line that names the wait.
