---
kind: fix
---
A proof an agent reads now closes its line when the check began after the last ticket under the line was done. The check keeps the time of the merge it read, which is a minute before the ticket is marked done, so a good check never counted. "Waiting on" no longer names a ticket that itself waits for the outcome; when only a count is missing, it shows how many are still to come.
