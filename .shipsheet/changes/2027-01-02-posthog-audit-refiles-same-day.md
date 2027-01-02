---
kind: fix
---
A PostHog audit that closes with no record is now followed the same day by a new audit. Before, the second filing reused the first one's daily key and got the closed ticket back, so no audit ran and `faults --reports` stayed at 2 ("no record yet" for the engine and the app).
