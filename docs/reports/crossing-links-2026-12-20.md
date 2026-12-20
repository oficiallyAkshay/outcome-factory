# Open links that crossed two outcomes, converted (2026-12-20)

Made with `node scripts/convert-crossing-links.mjs` against the live board: a dry run first, then the real run, then a second dry run. Counts and ids only.

## Before

3428 tickets read. 159 ticket links crossed two outcomes. 152 of them had finished or cancelled work at one end and were left alone. 7 were open at both ends.

## The run

| Count | Value |
|---|---|
| Links converted | 7 |
| Outcome links made | 0 (each outcome link was already there) |
| Tickets that newly wait | 0 |
| Skipped loops | 0 |
| Failed | 0 |

| Outcome link (waiter waits on blocker) | Ticket links removed |
|---|---|
| OSS-2901 waits on OSS-2900 | OSS-2951 -> OSS-2950 |
| OSS-2901 waits on OSS-2899 | OSS-2951 -> OSS-2939 |
| OSS-2901 waits on OSS-2895 | OSS-2951 -> OSS-2940, OSS-2942 -> OSS-2934 |
| OSS-2900 waits on OSS-2898 | OSS-2941 -> OSS-2924 |
| OSS-2895 waits on OSS-2898 | OSS-2934 -> OSS-2924 |
| OSS-2728 waits on OSS-2708 | OSS-2729 -> OSS-2708 |

## After

The second dry run: links converted 0, outcome links made 0, tickets that newly wait 0, skipped loops 0. Open links crossing two outcomes: 0. The tracker no longer holds the removed links (checked on OSS-2951 and OSS-2729).
