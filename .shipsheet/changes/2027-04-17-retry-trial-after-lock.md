---
kind: fix
---
A trial that a "database is locked" fault failed now rests two minutes, not a day. A timer in the engine runs it again and, on a pass, switches the change on and ends its alarm. Before, the record stayed failed for a day (or, when the trial threw, nothing ran again until a restart), so the changes stream stayed off. Real failures still rest a day.
