A pull request that is open with no failed check but with a required check that never started now tells its agent to close and reopen it, so landing no longer loops on a merge that GitHub refuses.
