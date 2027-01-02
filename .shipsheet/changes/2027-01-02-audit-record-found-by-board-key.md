---
kind: fix
---
A done audit that gave no PostHog read now keeps its record, so `faults --reports` stops counting the engine and the Mac app as having no record: the end check looked up the repository in the adapters, which never hold it, instead of the rules.
