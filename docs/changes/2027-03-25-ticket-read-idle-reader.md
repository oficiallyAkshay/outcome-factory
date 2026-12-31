A read of a ticket that would wait behind another read on its reader thread now goes to an idle reader thread, so a first read of a ticket no longer waits for the one before it.
