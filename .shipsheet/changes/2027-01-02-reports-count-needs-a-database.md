---
kind: fix
---
`faults --reports` now stops with an error when the database its settings name does not exist, instead of reading an empty board as 2. The 2 the proof kept reading were the two listed repositories with no PostHog record yet; both now hold one.
