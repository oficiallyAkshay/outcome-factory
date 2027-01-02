---
kind: fix
---
`memory --overhead` now counts a reading with more than eight jobs as eight jobs, so the wrappers and helpers of 26 jobs no longer pin the number at 9 GB. The engine also records a switch each time it starts, so a reading taken before the running code never counts.
