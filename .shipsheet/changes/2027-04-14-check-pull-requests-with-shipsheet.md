---
kind: fix
---
The gate job checks each pull request with the pinned Shipsheet step (mode check) in place of scripts/pr-kind.mjs and scripts/note-check.mjs, and `npm run prepush` runs the same version. A pull request still passes with the old description lines (Kind:, Title:, Note:, Picture:, No note:) or with a change file under .shipsheet/changes/. New developer text goes in the body of the change file. The 1,817 files in docs/changes stay as they are, and the old scripts stay until a later outcome removes them.
