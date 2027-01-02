---
kind: fix
---
A PostHog audit that ends with no `posthog` object now goes back once for it. Before, it kept a "no read" record with 0 bad reports, so the report check read 0 without any read of PostHog. A second result with none still keeps that record.
