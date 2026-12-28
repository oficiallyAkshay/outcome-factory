A stopped PostHog watcher no longer freezes the fault report count: the engine reads it from PostHog every hour on its own clock, so `faults --reports` keeps a current number.
