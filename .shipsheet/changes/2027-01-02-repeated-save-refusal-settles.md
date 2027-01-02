---
kind: fix
---
A save that fails the same way three times in a row is recorded once as not whole, whatever the words of the refusal, so the saved alarm stops returning for each new kind of refusal. A passing fault (network, timeout, rate limit) is still retried.
