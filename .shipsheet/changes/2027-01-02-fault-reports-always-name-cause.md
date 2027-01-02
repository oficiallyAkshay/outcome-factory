---
kind: fix
---
A fault report with no cause is refused at the sender: the cause field of engine_fault and app_fault is required in the telemetry allowlist, and the engine fills in the listed word for its kind, and the cause of an engine_fault is never unknown.
