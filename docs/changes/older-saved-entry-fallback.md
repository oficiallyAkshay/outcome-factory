Kind: fix

A run whose newest saved commit is on no branch now starts from the newest older saved entry that is reachable, and the missing-commit alarm clears. The alarm stays only when no older entry is reachable.
