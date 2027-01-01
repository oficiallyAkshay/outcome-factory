---
kind: feature
title: See what each line waits on
sentence: Each proof line that is not met now shows what it waits on, with a time when one is known, in every release.
picture: .github/notes/line-waits-on.svg
---
The engine now works out what each proof line that is not met waits on: a side run of the new `waiting` job asks the cheapest model that passes for one outcome at a time, code keeps only rows that link to a real file, GitHub address or open ticket, and works out each clock time from the schedule the file declares. The answers are kept in the store and served at `GET /api/waiting` (API 0.27.0). An outcome is asked again only when its facts change, a named time passes or a named ticket closes, at most twice an hour, and every 6 hours with nothing changed; at most 2 runs work at once, beside the slots, and none starts while ticket work waits for a place.
