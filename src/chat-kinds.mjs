// The contract of each kind of object that has a chat (src/chat-service.mjs serves them all). A kind is one record:
//   kind     the name in the route: /api/chats/<kind>/<id>
//   noun     what the owner calls the object ("question", "proof")
//   reads    (db, id) => { blocks: [string], images?: [{ caption, type, data }] }: what the reply agent reads, as data
//   example  one message the owner might send, shown as the field's hint
//   files    { accepts: [mime type, or a family such as image/*], max }: the files a message may carry ([] and 0: none); each is a file already kept on the object's ticket (POST /api/tickets/:id/attachments), at most the answer box's size
//   ticket   (optional) id => the ticket that keeps the object's files; the object's own id when the contract has none
//   closed   (db, id) => null (no such object) | { closed: boolean, words }: a closed object's chat is read only, and `words` say so
//   acts     [{ id, label, route | form, needsReason, quick, by: 'owner' }]: what a reply may propose and the owner may press
//            route: "METHOD /api/path/:param" run through the engine's own route; form: the name of an app form it opens
//            takes: 'text' | 'ticket' (optional): the proposal carries the proposed text of an edit, or the proposed ticket to file
//   params   (db, id) => { name: value }: fills the :params of an act's route
// The app reads the contracts from GET /api/chats/contracts, so there is one list. An act is run only when the owner presses it, through
// its own route: the service never runs one, and `by` is always 'owner'.
import { questionBlocks, chatImages } from './question-chat.mjs';

const PART = ['kind', 'noun', 'reads', 'example', 'files', 'closed', 'acts'];
const ROUTE = /^(GET|POST|PUT|PATCH|DELETE) \/api\/\S+$/;

// The faults of one contract, each a plain sentence; none means it holds.
export function contractFaults(c) {
  const out = [];
  if (!c || typeof c !== 'object') return ['the contract is not a record'];
  for (const k of PART) if (c[k] === undefined || c[k] === null || c[k] === '') out.push(`${c.kind ?? '(no kind)'}: the contract has no ${k}`);
  if (c.kind !== undefined && !/^[a-z][a-z0-9-]*$/.test(String(c.kind))) out.push(`${c.kind}: the kind is lowercase words joined by hyphens`);
  for (const k of ['reads', 'closed']) if (c[k] !== undefined && typeof c[k] !== 'function') out.push(`${c.kind}: ${k} is a function`);
  for (const k of ['noun', 'example']) if (c[k] !== undefined && (typeof c[k] !== 'string' || !c[k].trim())) out.push(`${c.kind}: ${k} is a sentence`);
  if (c.files !== undefined && !(Array.isArray(c.files?.accepts) && Number.isInteger(c.files?.max) && c.files.max >= 0)) out.push(`${c.kind}: files is { accepts: [types], max: a count }`);
  if (c.acts !== undefined && !Array.isArray(c.acts)) out.push(`${c.kind}: acts is a list`);
  const seen = new Set();
  for (const a of Array.isArray(c.acts) ? c.acts : []) {
    const at = `${c.kind}: action ${a?.id ?? '(no id)'}`;
    if (!a?.id || seen.has(a.id)) out.push(`${at} has no id, or its id repeats`);
    seen.add(a?.id);
    if (!a?.label) out.push(`${at} has no label`);
    if (typeof a?.needsReason !== 'boolean') out.push(`${at} does not say whether it needs a reason`);
    if (typeof a?.quick !== 'boolean') out.push(`${at} does not say whether it is a quick action`);
    if (!a?.route && !a?.form) out.push(`${at} has neither an engine route nor a named app form`);
    if (a?.route && a?.form) out.push(`${at} has both a route and a form`);
    if (a?.route && !ROUTE.test(String(a.route))) out.push(`${at} has a route that is not "METHOD /api/path"`);
    if (a?.takes !== undefined && !['text', 'ticket'].includes(a.takes)) out.push(`${at} takes text or ticket`);
    if (a?.form !== undefined && (typeof a.form !== 'string' || !a.form.trim())) out.push(`${at} has a form with no name`);
    if (a?.by !== 'owner') out.push(`${at} can run without the owner pressing it (by is owner)`);
  }
  if (c.acts?.some?.(a => a?.route) && typeof c.params !== 'function') out.push(`${c.kind}: an action has a route, so the contract needs params`);
  return out;
}

const OWNER = { by: 'owner' };
// The files a message may carry: the kinds the answer box takes (pictures, text files, PDFs, voice notes), each at most the answer box's size.
const FILES = { accepts: ['image/*', 'text/*', 'application/pdf', 'audio/*'], max: 4 };
export const QUESTION = {
  kind: 'question',
  noun: 'question',
  example: 'Why is the first option safer?',
  files: FILES,
  reads(db, ticket) {
    const q = db.openQuestion(ticket);
    return { blocks: q ? questionBlocks(db, ticket, q).blocks : [], images: q ? chatImages(db, q.body) : [] };
  },
  closed(db, ticket) {
    if (!db.ticket(ticket)) return null;
    return db.openQuestion(ticket) ? { closed: false, words: '' } : { closed: true, words: 'This question is answered or closed. Its chat is read only.' };
  },
  params: (db, ticket) => ({ ticket }),
  acts: [], // a chat never answers a question: the owner answers it on its own card
};

// A proof is an outcome and the key of its line, written `<outcome>:<key>`: an edited proof keeps the key, so it keeps its chat.
export const splitProof = id => { const i = String(id).indexOf(':'); return i < 1 ? null : { outcome: id.slice(0, i), key: id.slice(i + 1) }; };
const lineOfProof = (db, id) => { const p = splitProof(id); return p && db.ticket(p.outcome) ? db.lines(p.outcome).find(l => l.key === p.key) ?? null : null; };
const short = (v, n = 1500) => String(typeof v === 'string' ? v : JSON.stringify(v ?? null)).slice(0, n);
export const PROOF = {
  kind: 'proof',
  noun: 'proof',
  example: 'What does this proof wait for?',
  files: FILES,
  ticket: id => splitProof(id)?.outcome ?? id,
  reads(db, id) {
    const l = lineOfProof(db, id), p = splitProof(id);
    if (!l) return { blocks: [] };
    return { blocks: [
      `[line] ${JSON.stringify({ outcome: p.outcome, line: l.line, key: l.key, text: l.text, detail: l.detail ?? null })}`,
      `Proof:\n${l.proof ? short(l.proof, 3000) : '(none)'}`,
      `State and last reading:\n${short({ state: l.state, value: l.value ?? null, evidence: l.evidence ?? null, next: l.next ?? null, removed: l.removed ?? null })}`,
    ] };
  },
  closed(db, id) {
    const l = lineOfProof(db, id);
    if (!l) return null;
    if (l.removed) return { closed: true, words: 'This proof was removed. Its chat is read only.' };
    return l.state === 'met' ? { closed: true, words: 'This proof is met. Its chat is read only, and it opens again if the proof opens again.' } : { closed: false, words: '' };
  },
  params(db, id) { const l = lineOfProof(db, id); return l ? { id: splitProof(id).outcome, line: l.line } : {}; },
  acts: [
    { id: 'check', label: 'Check now', route: 'POST /api/tickets/:id/lines/:line/check', needsReason: false, quick: true, ...OWNER },
    // The same route with { count: true }: the reading counts as a scheduled one does.
    { id: 'check-count', label: 'Check and count', route: 'POST /api/tickets/:id/lines/:line/check', body: { count: true }, needsReason: false, quick: true, ...OWNER },
    { id: 'met', label: 'Mark met', route: 'POST /api/tickets/:id/lines/:line/met', needsReason: true, quick: true, ...OWNER },
    { id: 'remove', label: 'Remove the proof', route: 'DELETE /api/tickets/:id/lines/:line/proof', needsReason: true, quick: true, ...OWNER },
    { id: 'edit', label: 'Open the edit', form: 'proof-editor', takes: 'text', needsReason: false, quick: false, ...OWNER },
    // The proposed ticket is filed under this proof's line through the one ticket door.
    { id: 'file', label: 'File the ticket', route: 'POST /api/tickets/:id/lines/:line/file', takes: 'ticket', needsReason: false, quick: false, ...OWNER },
  ],
};

const registry = new Map([[QUESTION.kind, QUESTION], [PROOF.kind, PROOF]]);
export const kinds = () => [...registry.values()];
export const kindOf = name => registry.get(String(name)) ?? null;
// A kind joins with its contract alone. A contract with a fault is refused, naming each.
export function registerKind(c) {
  const bad = contractFaults(c);
  if (bad.length) throw new Error(`invalid chat contract: ${bad.join('; ')}`);
  registry.set(c.kind, c);
  return () => registry.delete(c.kind);
}

// The contract as the app reads it: no function, each route as a shape.
export const publicContract = c => ({ kind: c.kind, noun: c.noun, example: c.example, files: c.files,
  acts: c.acts.map(a => ({ id: a.id, label: a.label, ...(a.route ? { route: a.route } : { form: a.form }), ...(a.body ? { body: a.body } : {}), ...(a.takes ? { takes: a.takes } : {}), needsReason: a.needsReason, quick: a.quick })) });
// An act's route with the object's own ids in it: "POST /api/tickets/A-1/lines/2/check".
export function routeOf(c, db, id, act) {
  const p = c.params?.(db, id) ?? {};
  return act.route ? act.route.replace(/:([a-z]+)/g, (m, k) => p[k] === undefined ? m : encodeURIComponent(p[k])) : null;
}
