`faults --reports` now lists each failing fault report group after the count: its fingerprint and what is missing, a cause class, a place or a stated reason for none. The first line is still the bare count.

A stored look that holds a count but an empty list of groups now also prints a "groups not listed" line, so the count never stands alone.
