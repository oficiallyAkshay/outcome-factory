---
kind: fix
---
The planted press now puts its test ticket back when a tracker pull closed or dropped it, so it no longer fails on a missing ticket. A press whose tab never writes an end record is closed by the engine with a record: loaded when the page answered, a reason when the start gave one, failed only when the start never finished.
