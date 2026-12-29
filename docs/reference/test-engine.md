# test-engine

```bash
outcome-factory test-engine [--port n]
```

Starts an engine on a new, empty board and prints one line of JSON with its address and token: `{"url":"http://127.0.0.1:<port>","token":"<token>"}`. Chat case runs use it to drive the real chat against a real engine.

- **The board** is in memory and is gone when the process ends. A test chat it serves never shows in the owner's chats, and no action of his objects runs: the agent proposes none.
- **The agent** answers with no model. It reads the order in the newest owner message:

| Order | Reply |
| --- | --- |
| `[test:answer]` (or no order) | One short answer. |
| `[test:slow]` | Six parts, each after a short pause. |
| `[test:halfway]` | Three parts, then it fails: the chat keeps the three as the partial reply. |
| `[test:fail]` | Fails at once with no text. |
| `[test:silent]` | Ends with no reply. |
