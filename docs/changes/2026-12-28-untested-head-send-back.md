When a pull request's gate fails with no passed test run for its head, the build is now told to push a new commit, not to edit the body or rerun the gate, because neither starts the tests.
