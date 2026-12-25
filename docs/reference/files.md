# files

```bash
outcome-factory files [empty|keep|shrink] [--config <file>]
```

The bytes of attachments, documents, pictures, pages and run inputs are files beside the work database: `<db>.files/<first two letters of the hash>/<hash>`, such as `work.db.files`, in folders only your user can open. The database row holds the hash, the type, the size of what it still holds and the time. A file is written whole before a row points to it, and it is read back and checked against its hash when it is used.

The engine copies each row written before this to its file, in small batches, once an hour. It can stop at any point and goes on at the next pass. It writes only while the disk keeps `minFreeGb` free after the batch; with less it stops and raises the alarm `engine:blob-disk`. Each pass also reads back a share of the stored bytes, so every one is checked within a day. By default the rows keep their bytes too, so a release from before stored files still reads everything, whether it runs beside this one during an update or after you go back to it. The price is that the files take their space twice.

| Command | What it does |
| --- | --- |
| `files` | Prints how many stored files there are and how many rows still hold their bytes. |
| `files empty` | From now on a row is emptied once its file was read back and matched. It refuses while a job or the serving engine of an older release is running, and while an engine runs but does not answer. While rows are emptied, an older release refuses to open the database. |
| `files keep` | Puts the bytes back into the emptied rows. Run it before you go back to a release from before stored files. Older releases open the database again once no row is left empty. |
| `files shrink` | Returns the freed space to the disk (`VACUUM`). Stop the engine first. It needs free disk of twice the size the database will have, and it refuses with less. Without it, new writes use the freed space first. |

A missing or damaged file of an emptied row is taken from the snapshot folder, or from the second copy (`snapshots.copyTo`). When no place holds it, the read fails with a message that names the file, and the engine raises the alarm `engine:blob-lost`.

If you copy or rename the database file by hand, do the same with its files folder: the copy reads `<copy>.files`, not the folder of the original.

Back to the [README](../../README.md) · [all commands](./)
