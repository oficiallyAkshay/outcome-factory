---
kind: fix
---
The saved alarm of a run is raised at the third failed save in a row, not the first. A save that failed once or twice and then worked raised the alarm and cleared it, and each pair counted as a recovery, so three such runs in a day filed the recurring-alarm ticket again. A whole save starts the count again.
