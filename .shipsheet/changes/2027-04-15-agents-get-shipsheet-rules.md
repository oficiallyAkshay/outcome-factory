---
kind: fix
---
A build prompt now holds the change rules (a change file under .shipsheet/changes/, and for a feature its note and picture) for each repository that has a .shipsheet/settings.json, and none for one without. The per-repository releaseNotes setting is gone from the config schema.
