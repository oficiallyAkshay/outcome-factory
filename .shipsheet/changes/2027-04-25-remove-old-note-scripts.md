---
kind: fix
---
The old release and note scripts (next-version, release-notes, note-check and note-rewrites.json) and the RELEASE_WITH switch back to them are removed from the engine. Shipsheet makes the release; the few helpers it still needs (newest tag, merged pull requests, outcome states) live in scripts/release-tags.mjs. The 51 old notes and their fixture stay, and tests/notes-kept.test.mjs now checks the feed after the Shipsheet release steps. A new test fails if an old script or the switch comes back. The files in docs/changes stay as they are.
