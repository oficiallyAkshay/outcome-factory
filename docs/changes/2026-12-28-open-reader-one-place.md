The work database now opens read-only in one place, `openReader` in `src/db.mjs`, and six readers call it with their own wait.
