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

## A move made one more (2026-12-20, later)

A tracker move at 21:01:57Z put OSS-3074 under OSS-3313 and OSS-3075 under OSS-2261. Both had been under OSS-3073, so the link OSS-3075 -> OSS-3074 then crossed two outcomes. The engine now converts such a link itself when its tracker read sees a ticket move to another parent; this one was converted with the same script: a dry run, the real run, then a second dry run.

3431 tickets read.

| Count | Value |
|---|---|
| Links converted | 1 |
| Outcome links made | 1 |
| Tickets that newly wait | 19 |
| Skipped loops | 0 |
| Failed | 0 |

| Outcome link (waiter waits on blocker) | Ticket links removed |
|---|---|
| OSS-2261 waits on OSS-3313 | OSS-3075 -> OSS-3074 |

Tickets that newly wait (open tickets under OSS-2261 with no link of their own to OSS-3313): OSS-3120, OSS-3121, OSS-3091, OSS-3089, OSS-3387, OSS-3385, OSS-3384, OSS-1919, OSS-1918, OSS-3372, OSS-3371, OSS-3370, OSS-3357, OSS-3356, OSS-3347, OSS-3081, OSS-3082, OSS-3080, OSS-3076.

The second dry run: links converted 0, outcome links made 0, tickets that newly wait 0, skipped loops 0. Open links crossing two outcomes: 0. Read back from the engine: OSS-2261 waits on OSS-3313, and OSS-3075 has no blockers.
