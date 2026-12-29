// Files a person adds to a ticket in the app (the answer box and the goal box: POST /api/tickets/:id/attachments). Each one is
// uploaded to the ticket in its tracker when the tracker can take a file (the adapter's `attach`: Linear), then kept in the
// engine's blobs as an `attachment` entry. Every later agent run on the ticket gets them: pictures and PDFs as files in its folder
// that it opens with its Read tool (Claude Code shows a picture as a picture and a PDF page by page), text files as their text.
import { tracked } from './stage.mjs';
import { httpError } from './http-error.mjs';
import { safeName } from './attachment-files.mjs';
import { sizeFields } from './image-size.mjs';

export { safeName, attachmentsOf, agentFiles } from './attachment-files.mjs';
export const MAX_BYTES = 20 * 1024 * 1024; // one file

// Keep one file on a ticket. A tracker that refuses it fails the call (502) and nothing is kept, so a retry starts clean.
export async function attach(db, tracker, ticket, { name, type, data }) {
  if (!data?.length) throw httpError(400, 'the file is empty');
  name = safeName(name); type = String(type || 'application/octet-stream').split(';')[0].trim();
  let url = null;
  if (tracker?.attach && tracked(ticket, tracker.name)) {
    try { url = (await tracker.attach(ticket.id, { name, type, data })) ?? null; }
    catch (e) { throw httpError(502, `the tracker did not take the file: ${String(e.message ?? e).slice(0, 160)}`); }
  }
  const hash = db.putBlob(data, type);
  const body = { name, type, size: data.length, hash, url, ...sizeFields(data) };
  db.addEntry({ ticket: ticket.id, kind: 'attachment', key: `attachment:${ticket.id}:${hash}:${name}`, body });
  return body;
}
