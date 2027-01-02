---
kind: fix
---
A job service can now read the API credit keys of its Pool Shark from 1Password Connect, so text jobs spend the credit before the subscription accounts. A Mac names the place in the new setting `creditKeys` (the adapter, the references and a key name pattern); a Railway cell sets `CELL_POOL_CREDIT` to the same JSON. Each place uses its own Connect token, which reaches only the Pool Shark process and never the job's agent. With nothing set, the Pool Shark file is as before.
