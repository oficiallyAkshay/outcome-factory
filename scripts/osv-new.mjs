// The security holes a pull request adds: the ones osv-scanner finds in the head and not in the base. A hole already in the base does not
// count. Usage: node scripts/osv-new.mjs <head.json> [<base.json>]; both are osv-scanner --format json reports.
// Exit 0: no new hole. Exit 1: new holes, each printed. Exit 2: the head report is missing or unreadable (a crashed scan never reads as clean).
// (Written in a dense style on purpose: the push screen of this repository is slow on short lines that many files share.)
import { readFileSync, existsSync } from 'node:fs'; import { fileURLToPath } from 'node:url';
// The set of "ecosystem name version id" a report holds, whatever file each package came from.
export const holes = (report) => new Set((report?.results ?? []).flatMap((r) => (r.packages ?? []).flatMap((p) => (p.vulnerabilities ?? []).map((v) => `${p.package?.ecosystem} ${p.package?.name} ${p.package?.version} ${v.id}`))));
export const newHoles = (head, base) => { const known = holes(base); return [...holes(head)].filter((h) => !known.has(h)).sort(); };
const read = (path) => { try { const j = JSON.parse(readFileSync(path, 'utf8')); return Array.isArray(j?.results) ? j : null; } catch { return null; } };
const main = () => {
  const [headPath, basePath] = process.argv.slice(2);
  const head = headPath && existsSync(headPath) ? read(headPath) : null;
  if (!head) { console.error('osv-scanner left no readable report for the head: the scan did not run'); return 2; }
  // A base with no report had nothing to scan (the file is new in this pull request): every hole of the head is then new.
  const added = newHoles(head, basePath && existsSync(basePath) ? read(basePath) : null);
  if (!added.length) { console.log(`no new security hole (${holes(head).size} in the head, all in the base too)`); return 0; }
  console.error(`${added.length} security hole${added.length === 1 ? '' : 's'} this pull request adds:\n${added.join('\n')}`); return 1; };
if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main());
