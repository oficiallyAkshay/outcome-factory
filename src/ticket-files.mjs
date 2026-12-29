// The files a ticket holds in its tracker, read before an agent step and kept on the ticket as the app's own files are
// (src/attachments.mjs), so agentFiles writes them into the step's folder. The step never starts without one: a file that cannot be
// read is a short fault for FILE_TRIES tries, then the step fails and names the file and why. A list that cannot be read stops
// nothing by itself: the step goes on with the files of the ticket's text and of the last list read.
import { MAX_BYTES, attachmentsOf } from './attachments.mjs';
import { sizeFields } from './image-size.mjs';
import { safeName } from './attachment-files.mjs';
import { tracked } from './stage.mjs';
import { filesOf } from '../adapters/tracker/linear-queries.mjs';

export const FILE_TRIES = 3;
const WAIT_MS = 60_000;
const FINAL = /answered 4(?!08|29)\d\d|too large|address is not on/; // src: adapters/tracker/core.mjs getFile
const ENDINGS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'application/pdf': 'pdf' }; // the Read tool knows a picture by its ending
const bare = url => String(url).split('?')[0];
// A picture the engine itself put on a ticket (the screenshots at a merge, src/steps.mjs) is not a file a person attached.
export const engineUploaded = (db, url) => { if (url) db.kv(`upload:${bare(url)}`, '1'); };

export async function keepTicketFiles(db, tracker, ticket, tries = `filetry:${ticket?.id}`) {
  if (!db || !tracker?.files || !tracked(ticket, tracker.name)) return;
  const fail = why => {
    // An outage is read again for as long as it lasts: only a refusal that will not change counts as a try.
    if (!FINAL.test(why)) return Object.assign(new Error(`${why}; it is read again in a minute`), { kind: 'transient', retryAt: db.now() + WAIT_MS });
    const n = Number(db.kv(tries) ?? 0) + 1;
    if (n < FILE_TRIES) { db.kv(tries, String(n)); return Object.assign(new Error(`${why}; it is read again in a minute`), { kind: 'transient', retryAt: db.now() + WAIT_MS }); }
    db.kvDelete(tries);
    return Object.assign(new Error(`${why}; the step did not start, after ${FILE_TRIES} tries`), { kind: 'fatal' });
  };
  let files;
  const last = `filelist:${ticket.id}`;
  try { files = await tracker.files(ticket.id); db.kvJson(last, files); }
  catch { files = [...filesOf({ description: ticket.body }), ...db.kvJson(last) ?? []]; }
  const have = new Set(attachmentsOf(db, ticket.id).filter(f => f.url && db.blob(f.hash)).map(f => bare(f.url)));
  for (const f of files) {
    if (have.has(bare(f.url)) || db.kv(`upload:${bare(f.url)}`)) continue;
    have.add(bare(f.url));
    let name = safeName(f.name);
    let got;
    try { got = await tracker.download(f.url, MAX_BYTES); }
    catch (e) { throw fail(`the attached file ${name} cannot be given: ${String(e?.message ?? e).slice(0, 200)}`); }
    const { data, type } = got, ending = ENDINGS[type];
    if (ending && !/\.[a-z0-9]{1,5}$/i.test(name)) name = `${name}.${ending}`;
    const hash = db.putBlob(data, type);
    db.addEntry({ ticket: ticket.id, kind: 'attachment', key: `attachment:${ticket.id}:${hash}:${name}:${bare(f.url)}`, body: { name, type, size: data.length, hash, url: f.url, ...sizeFields(data) } });
  }
  db.kvDelete(tries);
}
