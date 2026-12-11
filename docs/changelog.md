# Changelog

## Next

- `docs/filing.md` says how to file work the engine can run, and `node scripts/check-filing.mjs <outcome id>` checks a filed outcome against it.
- Only a read of the tracker sets a tracker ticket's open, held, closed or cancelled state. Each status the engine writes is read back from that ticket at once, and the read is applied like a pull. When you moved the ticket since the engine's last read, your status stays: the engine writes nothing over it and leaves a note on the ticket. A gate the engine closes, a restart of a cancelled ticket, a parked ticket you send on or drop, and a done ticket taken back for picks now change in the tracker first and in the engine only once read back (one tick later). Local-board tickets change at once, as before.
- A question's choice can carry several pictures, each with a short label (such as Add, Signed, Held, Needs you), in `images`; a single `image` still works. The API returns them in order. Agents are told to save one file for each screen or state, never a stitched strip, and a picture more than 4 times wider than high is sent back once to be split.
