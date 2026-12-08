# The pages workflow

Deploys `site/` to GitHub Pages: by hand, on a merge that changes `site/`, and after each footfall run. Before the upload it copies `footfall.numbers.json` from the `footfall` branch to `site/numbers.json`, which the footer bar reads. Every step after the checkout is skipped when `site/index.html` is missing.

Back to the [README](../../README.md) · [all workflows](./)
