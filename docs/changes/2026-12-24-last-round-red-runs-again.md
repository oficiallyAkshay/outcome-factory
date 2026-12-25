A pull request whose checks fail on the head of the last fix round now runs its failed jobs again once before the engine files a fault, so one flaky check on the final head no longer stops the build.
