---
kind: fix
---
The fault report count stayed at 2 because the one PostHog audit ticket was held by a blocker that never finished, and an open audit kept the engine from filing another. Each counted repository has no record, so the count reads 2 (1 for each). An audit held by an unfinished blocker no longer counts as open, so a new audit that can run is filed.
