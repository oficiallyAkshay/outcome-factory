// The files a chat message carries (src/chat-service.mjs). A file is one the person already added to the object's ticket with
// POST /api/tickets/:id/attachments (src/attachments.mjs: the same store, the same size limit), named here by its hash. A voice note
// goes with its transcript, which the app writes by dictation; the reply agent reads the transcript, never the sound.
import { attachmentsOf, kindOf as fileKind, tooLargeWords, wrongKindWords } from './attachment-files.mjs';
import { MAX_BYTES } from './attachments.mjs';
import { IMAGES, IMAGE_BYTES } from './question-chat.mjs';

export const TEXT_CHARS = 12_000, TRANSCRIPT_CHARS = 4_000;

const fits = (accepts, f) => {
  const k = fileKind(f), type = String(f.type);
  return accepts.some(a => a === type || (a.endsWith('/*') && type.startsWith(a.slice(0, -1))) || (a === 'text/*' && k === 'text') || (a === 'application/pdf' && k === 'pdf'));
};

// The files a message names ([{ hash, transcript? }]), as { files } kept on the message, or { status, error } with the words that refuse them.
export function pickFiles(db, c, ticket, refs) {
  if (refs === undefined || refs === null || (Array.isArray(refs) && !refs.length)) return { files: [] };
  if (!Array.isArray(refs)) return { status: 400, error: 'files is a list' };
  if (refs.length > c.files.max) return { status: 400, error: c.files.max ? `too many files: at most ${c.files.max}` : `a ${c.noun} chat takes no files` };
  const have = attachmentsOf(db, ticket), files = [];
  for (const r of refs) {
    const f = have.find(x => x.hash === r?.hash);
    if (!f) return { status: 400, error: 'no such file on this ticket: add it first' };
    if (f.size > MAX_BYTES) return { status: 413, error: tooLargeWords(f.name) };
    if (!fits(c.files.accepts, f)) return { status: 415, error: wrongKindWords(f.name, c.files.accepts) };
    const transcript = typeof r.transcript === 'string' ? r.transcript.trim().slice(0, TRANSCRIPT_CHARS) : '';
    files.push({ name: f.name, type: f.type, size: f.size, hash: f.hash, ...(transcript ? { transcript } : {}) });
  }
  return { files };
}

// What the reply agent gets of the files: text and transcripts as blocks, pictures and PDFs as images, and the names of the files it cannot read.
export function readFiles(db, files) {
  const blocks = [], images = [], unread = [];
  for (const f of files) {
    const k = fileKind(f), data = db.blob?.(f.hash)?.data;
    if (f.transcript) { blocks.push(`[${k === 'voice' ? 'voice note' : 'file'} ${f.name}, its transcript]\n${f.transcript}`); continue; }
    if (!data) { unread.push(`${f.name} (its bytes are not kept)`); continue; }
    if (k === 'text') {
      const text = Buffer.from(data).toString('utf8');
      blocks.push(`[file ${f.name}]\n${text.slice(0, TEXT_CHARS)}${text.length > TEXT_CHARS ? `\n[cut: ${text.length - TEXT_CHARS} more characters]` : ''}`);
    } else if (k === 'image' || k === 'pdf') {
      if (data.length > IMAGE_BYTES) unread.push(`${f.name} (too large for the reply agent to read)`);
      else images.push({ caption: f.name, type: k === 'pdf' ? 'application/pdf' : f.type, data: Buffer.from(data).toString('base64') });
    } else unread.push(`${f.name} (${k === 'voice' ? 'a voice note with no transcript' : 'a kind of file the reply agent cannot read'})`);
  }
  return { blocks, images: images.slice(0, IMAGES), unread: [...unread, ...images.slice(IMAGES).map(i => `${i.caption} (more files than the reply agent can see)`)] };
}
