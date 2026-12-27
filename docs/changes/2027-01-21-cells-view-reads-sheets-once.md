The cells view reads each machine sheet once for all tickets, not once for each ticket and machine, so a call to `GET /api/cells` no longer uses a core of the engine while many tickets are open.
