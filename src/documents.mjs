// A report or a plan the owner reads on a question (owner, 2026-12-09: "it comes to me with the report for my review ... show this as a
// plan document/report document and download it"). The agent writes it as a Markdown file in its folder and never commits it; the
// engine keeps its bytes as a blob, like a picture, so it outlives the folder.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';

export const DOCUMENT_TYPE = 'text/markdown';
export const DOCUMENT_BYTES = 2_000_000;
// The folder of a worktree the engine never commits (a run that ends unfinished keeps its other edits as a WIP commit).
export const REPORT_FOLDER = '.report';
const NAME = /\.(?:md|markdown)$/i;
export const isDocument = name => NAME.test(String(name ?? ''));

// The document's title: its first heading, else the file name without its ending.
export const titleOf = (text, name) => (/^ {0,3}#{1,6}[ \t]+(.*?)[ \t#]*$/m.exec(text)?.[1]?.trim() || String(name).replace(NAME, '')).slice(0, 120);

// The document `path` of the folder `dir`, kept: { hash, name, type, title }. Null for a file that is no document, is too large,
// is missing or is outside the folder.
export function keepDocument(db, dir, path) {
  if (!dir || !isDocument(path)) return null;
  try {
    const top = realpathSync(dir), f = realpathSync(resolve(top, String(path)));
    if (!f.startsWith(top + sep) || statSync(f).size > DOCUMENT_BYTES) return null;
    const data = readFileSync(f), name = basename(f);
    return { hash: db.putBlob(data, DOCUMENT_TYPE), name, type: DOCUMENT_TYPE, title: titleOf(data.toString('utf8'), name) };
  } catch { return null; }
}

export const documentsOf = question => (question?.attachments ?? []).filter(a => isDocument(a.name));
export const textOf = (db, a) => String(Buffer.from(db.blob(a.hash)?.data ?? '').toString('utf8'));
// The address a person opens or saves: the file name goes with it, so the download is named and typed as the document it is.
export const documentUrl = (a, base = '') => `${base}/api/blobs/${a.hash}${isDocument(a.name) ? `?name=${encodeURIComponent(a.name)}` : ''}`;

// What an agent reads when the report it names is not there.
export const lostDocument = names => `Your question names the report ${names.join(', ')}, and there is no such file in your folder (or it is over ${DOCUMENT_BYTES / 1e6} MB), so the owner would get no report. Write it at that path, do not commit it, and ask again with it in "attachments".`;
