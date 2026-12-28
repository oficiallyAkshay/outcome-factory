`faults --audit-reads` prints 0 when no audit has stored a PostHog record yet, where it used to exit with an error, so the proof of the audit-read line can read its source.
