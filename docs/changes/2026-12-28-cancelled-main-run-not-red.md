A pull request whose checks were cancelled is no longer read as green when the newest run on main was cancelled too, so its agent is told of the failed check and not sent back again and again.
