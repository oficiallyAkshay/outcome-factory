---
kind: fix
---
The engine no longer runs a line review: the proof check alone decides each Done-when line. The whole review runs once no child ticket is open, and it closes the outcome only when every line is met. A line with no proof on an open outcome holds its tickets and its outcome's review. They show `needs refiling: line 2 has no proof` (code `refile`), and the line view of `GET /api/tickets/:id` gives the same words as `held`. The hold ends by itself once the line gets a proof. The look at a proof line 10 minutes after its last ticket closed stays as a gaps look. It carries `gapsOnly` on the review's `lines` item in place of the `judge` list, files work and judges no line.
