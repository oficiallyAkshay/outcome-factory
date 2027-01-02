---
kind: fix
---
The app_fault cause list now holds one word for each kind of Mac app fault, and an APP_FAULT_CAUSE table in src/telemetry.mjs has one row for each kind, with a test that fails a kind with no row.
