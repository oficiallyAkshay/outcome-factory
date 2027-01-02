---
kind: fix
---
Every kind of engine fault report now carries a cause: crash, uncaught, slow and connect reports no longer send none. One table in the telemetry module holds a default cause for each kind, and a test fails a kind with no row.
