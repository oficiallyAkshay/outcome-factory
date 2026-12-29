// A ticket's files go on a branch, never in the tracker (docs/filing.md, "Files"): a file on the tracker's upload host reaches an agent
// only through the engine machine, so a job that needs it cannot start on another one. The filing door and the filing hook refuse a new
// ticket whose text points at one, and say what to do instead.
import { UPLOADS } from '../adapters/tracker/linear-queries.mjs';

const HOST = new RegExp(`https://${UPLOADS.replace(/\./g, '\\.')}/`, 'i');
export const BRANCH_WAY = 'Push the file to a branch of a private repository and name the branch and its folder in the ticket (docs/filing.md, "Files"); never attach it in the tracker.';

// The words a refusal gives, or null when the text (or any of the values of a list or object) holds no link to a tracker upload.
export function attachmentRefusal(...texts) {
  const flat = x => (x == null ? [] : Array.isArray(x) ? x.flatMap(flat) : typeof x === 'object' ? Object.values(x).flatMap(flat) : [String(x)]);
  return texts.flatMap(flat).some(t => HOST.test(t)) ? `it points at a tracker attachment (${UPLOADS}). ${BRANCH_WAY}` : null;
}
