---
kind: fix
---
The planted chat press now opens the app with the `chatPlant` flag the app reads, beside `planted`. Before, the app drew no planted question, every press failed with "No element found for selector", and the `questions check chat-opens` count stayed 0.
