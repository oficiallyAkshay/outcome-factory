---
kind: fix
---
In a repository with .shipsheet/settings.json, the merge step text tells the agent to commit a change file under .shipsheet/changes/ (or none for a change only to files in .shipsheet/not-shipped) and gives no Kind:, Title:, Note: or Picture: order. The gate's change job now runs scripts/change-file-check.mjs first: a pull request that changes a file outside .shipsheet/not-shipped and adds no change file fails, even when its description holds the old lines.
