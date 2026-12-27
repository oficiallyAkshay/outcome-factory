An update check that fails once, for example on a GitHub limit, no longer raises the `engine:update` alarm and recovers it an hour later: the alarm is raised at the third failed check in a row.
