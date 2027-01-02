---
kind: fix
---
The planted Open page question now sits in a work stream (the first one that is not the catch-all), so the graph and Needs, which open scoped to a stream on the live board, draw its card. An earlier planted ticket with no stream is moved into it on the next press. `plantedPress` and `ensurePlanted` take a `stream`; `bin/of.mjs` passes the first stream of the configured lanes.
