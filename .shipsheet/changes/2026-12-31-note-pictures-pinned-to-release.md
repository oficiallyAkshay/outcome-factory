---
kind: fix
---
The release step that turns raw note picture links into release assets no longer fails when a picture is missing from the tag of the note's own version: it then reads the file from the release commit, and from the GitHub API last. A raw link to the app repository becomes a release asset too, so no note picture points at a moving file.
