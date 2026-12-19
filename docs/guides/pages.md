# The pages workflow

Deploys the homepage and What's new of `site/` to GitHub Pages: by hand, on a merge to main that changes `site/`, and after each footfall or release workflow run completes. Before the upload it copies `footfall.numbers.json` from the `footfall` branch to `site/numbers.json`, which the footer bar reads, and downloads the latest release's `notes.json` into `site/notes.json`, which What's new reads, with each release picture it links copied to `site/notes/<tag>/`. It then copies only the published files (the list in the workflow, which `tests/pages-publish.test.mjs` checks) into `_site`, and uploads that folder. Every step after the checkout is skipped when `site/index.html` is missing.

Back to the [README](../../README.md) · [all workflows](./)
