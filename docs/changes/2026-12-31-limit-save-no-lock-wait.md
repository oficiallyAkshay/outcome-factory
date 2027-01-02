A cell-limit save (PUT cells/limits) is confirmed within 1 s while a job holds the database's write lock: its writes are kept and land when the lock frees, and a refused save keeps the old limit.
