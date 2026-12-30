The front process now reads GET /api/cells on a reader thread of its own, apart from GET /api/stats, so the two sums no longer wait on one thread in the load test of the live-size board.
