---
kind: fix
title: Home skips proofs that never end
note: Home no longer waits for a proof that must hold for a year or more, so one such proof does not stretch the timeline by years.
picture: none
---
`lineProof` in `src/plan-time.mjs` counted the hold of a proof as a wait in `GET /api/throughput`, which Home draws. A watch-only proof with a window of 3,650 days gave its stream one wait of 87,594 hours. A proof whose window is a year or more now adds no wait, both before its hold starts and while it runs (`held since ..., until ...`).
