---
kind: fix
---
The old note checker is removed from the engine: scripts/pr-kind.mjs and scripts/plain-note.mjs are gone, and so is the fallback in the push check. The push check now judges a change only through the Shipsheet step the gate pins. The outcome id pattern that the landing text and the release tags still need moved to src/outcome-id.mjs. The tests of the removed scripts are removed or rewritten, and tests/old-note-scripts.test.mjs now fails if either script or the kindFault helper comes back. The files in docs/changes stay as they are.
