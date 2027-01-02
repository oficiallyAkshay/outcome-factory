---
kind: fix
---
`slots check --here-only` no longer counts a run that fell to this Mac holding work no other place can take over: a run whose branch was rewritten (a force push no job service makes) and a run whose limit stop left its uncommitted edits in this worktree only. Each is listed as exempt with its cause (`rewrite-needs-force-push`, `work-held-here`). A run that fell for any other reason, and a limit stop that left no edits here, is still counted with its cause. The ticket's next run is placed as any other.
