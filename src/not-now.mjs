// One store of "Not now" for everything a question asks. The key is what is asked, never the ticket and never the words of the question:
//   a question with commands: the repository of the ticket and the list of commands (each trimmed, spaces folded, the list sorted);
//   an npm setup card: the package (src/npm-setup.mjs puts its own put-off in this same store).
// Two lists that are not the same list do not ask the same thing, so the question is asked. A question with no commands and no npm fields has no key.
// Records live in `entries` of kind `not-now`, never anywhere else:
//   not-now:off:<key>:<n>    { key, off: true|false, at, thing, choice?, ticket, round?, repo?, question? }   the newest row says whether the thing is put off
//   not-now:asked:<key>:<n>  { key, ticket, state: 'asked'|'ended' }                                         the tickets that asked, and the ones ended for it

import { createHash } from 'node:crypto';
import { startAgain } from './follow-up.mjs';
import { ENGINE_OPENED } from './inputs.mjs';

// The commands of a question, as questions.mjs reads them (a leaf: this file imports nothing of the question code).
const commandsOf = ({ commands = null } = {}) => (Array.isArray(commands) ? commands : []).map(c => String(c ?? '').replace(/\r/g, '').replace(/^\n+|\s+$/g, '')).filter(c => c.trim());

export const KIND = 'not-now';
export const NOT_NOW = 'Not now';
// "Not now", or a choice that declines in the same way: "Leave it archived", "Skip it", "Keep it as it is", "Later".
const DECLINE = /^(not now|not yet|later|leave\b|skip\b|keep\b|hold off|no thanks|no,? thank)/i;
export const isNotNow = choice => DECLINE.test(String(typeof choice === 'string' ? choice : choice?.label ?? '').trim());

const fold = c => String(c).replace(/\s+/g, ' ').trim();
// The key of a question, or null when it asks nothing that can be named.
export function keyOf(question, repo = null) {
  if (question?.npm && typeof question.npm === 'object' && question.npm.package) return `npm:${String(question.npm.package).trim()}`;
  const cmds = commandsOf({ commands: question?.commands }).map(fold).sort();
  if (!cmds.length) return null;
  return `cmd:${createHash('sha1').update(`${String(repo ?? '').toLowerCase()}\n${cmds.join('\n')}`).digest('hex').slice(0, 20)}`;
}

const rows = (db, prefix) => db.keyed(prefix).map(e => ({ ...e.body, rowKey: e.key, at: e.at }));
const seq = r => Number(r.rowKey.split(':').at(-1));
const newest = (db, prefix) => rows(db, prefix).sort((a, b) => seq(a) - seq(b));
const nextKey = (db, prefix) => `${prefix}${db.keyed(prefix).length + 1}`;
const offRows = (db, key) => newest(db, `not-now:off:${key}:`);

export const isOff = (db, key) => offRows(db, key).at(-1)?.off === true;
export const askedOf = (db, key) => [...new Map(newest(db, `not-now:asked:${key}:`).map(r => [r.ticket, r])).values()];

export function setOff(db, ticket, key, off, info = {}) {
  const last = offRows(db, key).at(-1) ?? {};
  const keep = off ? info : { thing: last.thing, choice: last.choice, repo: last.repo, question: last.question, round: last.round };
  db.addEntry({ ticket, kind: KIND, key: nextKey(db, `not-now:off:${key}:`), body: { key, off, at: db.now(), ticket, ...Object.fromEntries(Object.entries(keep).filter(([, v]) => v !== undefined)) } });
}
export const markAsked = (db, ticket, key, state) => db.addEntry({ ticket, kind: KIND, key: nextKey(db, `not-now:asked:${key}:`), body: { key, ticket, state } });

const thingOf = (q, repo) => {
  const cmds = commandsOf({ commands: q?.commands }).map(fold);
  return `${repo ? `${repo}: ` : ''}${cmds.length ? cmds.join(' ; ') : String(q?.text ?? '')}`.slice(0, 300);
};
// What a later start needs to ask the same question again.
const replay = q => Object.fromEntries(['text', 'body', 'choices', 'suggestion', 'evidence', 'class', 'commands', 'commandFacts', 'commandEnv', 'need', 'undoable', 'needsOwner'].filter(k => q?.[k] !== undefined).map(k => [k, q[k]]));

export const putOffText = thing => `The owner answered "Not now" to a question about this: ${thing}. Take the way your build says for "no": end this ticket, or go on without it. Say in your result that the owner put it off, and file no ticket for it.`;

// The answer to a question: a "Not now" puts the thing off. Returns true when it did.
export function answered(db, ticket, q, choice) {
  if (!isNotNow(choice)) return false;
  const repo = db.ticket(ticket)?.repo ?? null, key = keyOf(q?.body, repo);
  if (!key || key.startsWith('npm:')) return false;
  setOff(db, ticket, key, true, { thing: thingOf(q.body, repo), choice: String(typeof choice === 'string' ? choice : choice?.label), round: q.round, repo, question: replay(q.body) });
  markAsked(db, ticket, key, 'ended');
  return true;
}

// A ticket whose question is put off: its note says so, and the build is told once. Returns the text for the build.
export function endPutOff(db, ticket, key) {
  const last = offRows(db, key).at(-1), thing = last?.thing ?? key;
  markAsked(db, ticket, key, 'ended');
  db.addEntry({ ticket, kind: 'note', key: `not-now:${ticket}:${key}`, body: { text: `The owner put this off with "${last?.choice ?? NOT_NOW}": ${thing}. No question is raised and no ticket is filed for it.` } });
  return putOffText(thing);
}

// The list: one row for each thing put off. `start` is the button that starts it again.
export function listOff(db) {
  const keys = [...new Set(db.keyed('not-now:off:').map(e => e.body?.key).filter(Boolean))];
  return keys.flatMap(key => {
    const last = offRows(db, key).at(-1);
    if (last?.off !== true) return [];
    const first = offRows(db, key).findLast(r => r.off === true && r.ticket) ?? last;
    return [{ key, thing: last.thing ?? key, choice: last.choice ?? NOT_NOW, at: last.at, ticket: first.ticket, start: { method: 'POST', path: '/api/not-now/start', body: { key } } }];
  }).sort((a, b) => a.at - b.at);
}

// Whether a ticket ended for a thing the owner still puts off: its work is parked, not done (src/runner.mjs).
export function putOff(db, ticket) {
  const keys = new Set(db.keyed('not-now:asked:').map(e => e.body?.key).filter(Boolean));
  return [...keys].some(key => isOff(db, key) && askedOf(db, key).some(a => a.ticket === ticket && a.state === 'ended'));
}
// Work the owner puts off is parked (intent held), for the tracker and here. Starting it lifts the park (src/follow-up.mjs startAgain).
export function park(db, ticket) {
  db.tx(() => { db.setIntent(ticket, 'held', db.tracker?.() ?? null); db.setIntent(ticket, 'held'); });
}

// The owner's own start lifted this park (src/db.mjs lift marks a lift as the engine's), so the restart rule reads it as his input.
export const ownerStarted = (db, ticket) => db.kvDelete(`${ENGINE_OPENED}${ticket}`);

// Starting an entry clears it and starts the work of each ticket that ended for it. Returns { key, opened, ticket, question }: the caller
// asks `question` again on `ticket` (src/api.mjs), or null when the key is not put off.
export async function startNotNow(db, key, { adapters = {} } = {}) {
  const last = offRows(db, key).at(-1);
  if (last?.off !== true) return null;
  const ended = askedOf(db, key).filter(a => a.state === 'ended').map(a => a.ticket);
  const first = last.ticket ?? ended[0], at = offRows(db, key).length;
  const all = [...new Set([first, ...ended].filter(Boolean))];
  const start = t => startAgain(db, t, adapters, { key: `not-now:${key}:${at}`, text: `The owner started what he had put off: ${last.thing ?? key}.` });
  // The new ticket of a done one is filed first: a filing that fails leaves the entry as it was, so a second press files it.
  const filed = new Map();
  for (const t of all) if (db.ticket(t)?.stage === 'done') filed.set(t, await start(t));
  setOff(db, first, key, false);
  const opened = [];
  let ticket = first;
  for (const t of all) {
    markAsked(db, t, key, 'asked');
    const id = filed.get(t) ?? await start(t);
    if (!id) continue;
    if (id === t) ownerStarted(db, t);
    opened.push(id);
    if (t === first) ticket = id;
  }
  return { key, opened, ticket, question: last.question ?? null };
}
