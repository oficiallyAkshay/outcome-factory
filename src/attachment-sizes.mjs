// Sizes for the files stored before they were kept with the question (src/questions.mjs stamped): one background pass over the open
// questions and the files of their tickets. A file that cannot be read is skipped; the rest go on. Never run on a read of the list.
import { sizeFields } from './image-size.mjs';

export const SIZE = 'size:';
const REAL_HASH = /^[0-9a-f]{64}$/;
const later = () => new Promise(r => setImmediate(r));

// Returns { stamped, skipped }. `entry` bodies are patched in place (db.patchEntry), so every read after it sends the fields.
export async function backfillSizes(db, { log = () => {} } = {}) {
  let stamped = 0, skipped = 0;
  const fieldsOf = hash => {
    try { const data = db.blob(hash)?.data; const f = data ? sizeFields(data) : null; return f?.bytes ? f : null; } catch { return null; }
  };
  for (const ticket of db.openQuestionIds()) {
    try {
      // A question is never changed once written (a trigger of the database), so its old files' sizes are kept by hash: a file's
      // content never changes under its hash, and a read adds them to the question (sized below).
      for (const a of db.openQuestion(ticket)?.body?.attachments ?? []) {
        if (!a?.hash || !REAL_HASH.test(a.hash) || a.bytes != null || db.kvJson(SIZE + a.hash)) continue;
        const f = fieldsOf(a.hash);
        if (!f) { skipped++; continue; }
        db.kvJson(SIZE + a.hash, f); stamped++;
      }
      for (const e of db.entries(ticket, 'attachment')) {
        if (e.body.bytes != null || !REAL_HASH.test(e.body.hash ?? '')) continue;
        const f = fieldsOf(e.body.hash);
        if (!f) { skipped++; continue; }
        db.patchEntry(e.key, f); stamped++;
      }
    } catch (e) { skipped++; log(`sizes: ${ticket} skipped: ${String(e?.message ?? e).slice(0, 120)}`); }
    await later();
  }
  return { stamped, skipped };
}

// A question's attachment with the sizes kept for its hash when it has none of its own: a stored value read, never a file.
export const sized = (db, a) => (a?.hash && a.bytes == null ? { ...a, ...(db.kvJson(SIZE + a.hash) ?? {}) } : a);
