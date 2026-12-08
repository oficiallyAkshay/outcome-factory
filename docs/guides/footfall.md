# The footfall workflow

Runs once a day and by hand. A guard job first tries to read the clone ledger on the `badges` branch without a token. Until it can, the footfall job is skipped and the run passes. Once it can, Footfall writes `footfall.numbers.json` to the `footfall` branch, never main. While the repository is private, the ledger cannot be read without a token, so the job stays skipped.

Back to the [README](../../README.md) · [all workflows](./)
