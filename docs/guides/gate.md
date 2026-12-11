# The gate workflow

Runs on every pull request and every push to main. It runs `npm test` on Linux and macOS with Node 22 and 24, then the leak scan and an npm pack dry run. On a pull request it checks the kind line and, for a feature, the note: one plain sentence that keeps the checked rules of [plain-writing.md](../plain-writing.md), and its motion. The `gate` job is the one check name that branch rules and auto-merge wait on, whatever the matrix holds.

Back to the [README](../../README.md) · [all workflows](./)
