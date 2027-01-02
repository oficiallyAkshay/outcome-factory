---
kind: fix
title: Waiting jobs go out as bulk
sentence: Reviews, audits and judgment passes now ask Pool Shark for bulk routing.
picture: none
---
The engine adds `--batchable` to the job command of a review or audit run, a `check` step and a design judge, so their run records show `batchable` true. The job command drops the flag for a while when it refuses it as unknown. Pool Shark still decides the routing; no setting or path of the engine goes into it.
