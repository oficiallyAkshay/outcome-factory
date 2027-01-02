// A ticket's roles, read from its role record. A planning board keeps the record as a link attachment on the issue:
// https://<name>-role.invalid/1/<id>?roles=<a,b>[&...]&at=<ms>. The link Linear made last is the whole record (a newer link
// without a role ends it). Any <name> reads, so a record another tool on the same tracker wrote still counts. The engine writes
// one, on ROLE_HOST, only for a ticket it files with roles (adapters/tracker/linear.mjs). Pure.
export const ROLE_HOST = 'https://board-role.invalid/';
const ROLE_LINK = /^https:\/\/[a-z0-9-]+-role\.invalid\//;

// The roles that make an audit ticket's findings go to the owner as a pick before anything is filed.
export const PICK_ROLES = Object.freeze(['audit-pick', 'owner-review']);

const written = url => Number(/[?&]at=(\d+)/.exec(url)?.[1] ?? 0);

// links: [{ url, createdAt }] as Linear gives them. Any link off the role host is not a role link. Returns the roles of the newest.
export function rolesOf(links = []) {
  const mine = (links ?? []).filter(l => ROLE_LINK.test(String(l?.url ?? '')));
  if (!mine.length) return [];
  const time = l => Date.parse(l.createdAt) || 0;
  const newest = mine.reduce((a, b) => ((time(b) - time(a)) || (written(b.url) - written(a.url))) > 0 ? b : a);
  const query = String(newest.url).split('?')[1]?.split('#')[0] ?? '';
  const list = query.split('&').map(p => p.split('=')).find(([k]) => k === 'roles')?.[1] ?? '';
  try { return decodeURIComponent(list).split(',').map(s => s.trim()).filter(Boolean); } catch { return []; }
}

// The role record link written for a ticket filed with roles: its title and its url, as rolesOf reads it back.
export const roleLink = (key, roles, at = Date.now()) => ({ title: `Role: ${roles.join(', ')}`,
  url: `${ROLE_HOST}1/${String(key).replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 80)}?roles=${encodeURIComponent(roles.join(','))}&at=${at}` });

export const isPickGated = roles => (roles ?? []).some(r => PICK_ROLES.includes(r));

// Does a ticket's own text say its job ends by bringing the owner a choice ("show all five and ask which to build", "bring the owner
// three options", a Done-when line "The owner picked one", "Owner review: yes")? Such a ticket carries the owner-review role however it
// was filed (by the engine or by hand on the tracker), so his app shows the work comes to him and its result is his pick. Quoted text
// is an example, not the ask, and a product that "asks" a user is not the owner asked. Pure.
const ASKS = [
  /^\s*Owner review:\s*yes\b/im,
  /\bask (?:the owner|him) (?:again )?(?:which|to pick|to choose|whether to (?:build|merge|keep))\b/i,
  /\band ask (?:which|what to build|whether to build)\b/i,
  /\bbring (?:the owner|him) (?:the |a |an |two |three |four |five |\d+ )?(?:options|directions|ways|designs)\b/i,
  /\bbring (?:it|them) to (?:the owner|him)\b/i,
  /^[^\n]*(?<!\bwait(?:s|ed|ing)? )\bfor (?:his|the owner's|your) pick\b/i, // the title only: in the body it often tells of another ticket's pick
  /^\s*[-*]\s*\[[ xX]\]\s*(?:The owner|He) (?:picks?|picked|chooses|chose)\b/im,
  // His ruling from a written finding is the goal ("The owner rules keep or drop on X from one written finding"); "until he rules",
  // the owner ruled, per his ruling and "a goal that says the owner rules" only tell of a ruling.
  /(?<!\b(?:says|said|that) )\b(?:the owner|he) (?:rules|decides)\b[^.\n]*?\bfrom (?:a|one|the|this) (?:short |written )*(?:finding|report)\b/i,
  /\bgoes to (?:the owner|him) as a ruling\b/i,
  /^[^\n]*\b(?:send|put) (?:the owner|him) (?:one |a )?(?:review )?question\b/i, // the title only, as "for his pick"
];
// The "## Today" part tells what happens now, not what this ticket does: it is left out with the quoted text and quoted lines.
const unquoted = s => String(s ?? '').replace(/^##\s*Today\b[\s\S]*?(?=^##\s|(?![\s\S]))/gim, '').replace(/^\s*>.*$/gm, ' ').replace(/"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/g, ' ');
export const asksOwner = t => ASKS.some(re => re.test(unquoted(`${t?.title ?? ''}\n${t?.body ?? ''}`)));
// Is the ticket's result a look a person looks at and picks or approves, with or without a pull request? Its text asks the owner
// (src/roles.mjs asksOwner) and names a thing seen. Pure.
const SEEN = /\b(?:mock-?ups?|designs?|looks?|screens?|pages?|layouts?|logos?|palettes?|pictures?|wireframes?|windows?)\b/i;
// A thing the text says is absent ("no screen", "has no look, no page", "without a window") is not a thing seen: an engine-only ticket that
// says so is not look work, and a design brief has nothing to draw for it (live: its design brief could never finish).
const WORD = '(?:mock-?ups?|designs?|looks?|screens?|pages?|layouts?|logos?|palettes?|pictures?|wireframes?|windows?)';
const NEGATED = new RegExp(`\\b(?:no|without)\\s+${WORD}\\b(?:[,\\s]+(?:(?:or|and|nor)\\s+)?(?:no\\s+)?${WORD}\\b)*`, 'gi');
export const asksLook = t => asksOwner(t) && SEEN.test(`${t?.title ?? ''}\n${t?.body ?? ''}`.replace(NEGATED, ' '));

// Does an audit's own text rule that the owner gets no pick ("The owner gets no pick for this audit (ruled 2026-12-22): fix every
// finding", "Owner review: no")? Such an audit is not for his look, whatever its role record or its parent says: a round filed with
// the owner-review role asked him "Merge it?" for code, docs and tests with no picture. A change of it that shows a new look still
// asks, with its pictures (src/steps.mjs ownerYes). Quoted text and the "## Today" part do not rule, as in asksOwner. Pure.
const NO_PICK = [
  /^\s*Owner review:\s*no\b/im,
  /\b(?:the owner|he) gets no pick\b/i,
  /\bno pick (?:for|by|from) (?:the owner|him)\b/i,
  /\bno owner pick\b/i,
  /\b(?:the owner|he) (?:does not|is not asked to|never) picks?\b/i,
];
// The line `Owner review: yes` outranks every sentence beside it: it is the one setting of who picks.
export const reviewYes = t => /^\s*Owner review:\s*yes\b/im.test(unquoted(t?.body));
// The ticket's own `Owner review:` line, 'yes' or 'no'; null with none.
export const reviewLine = t => /^\s*Owner review:\s*(yes|no)\b/im.exec(unquoted(t?.body))?.[1].toLowerCase() ?? null;
// Does the ticket ask for a new layout of screens that exist? The line `Redesign: yes` or `Redesign: no` says; with none, the word in its
// title does. Such a drawing need not keep the structure of today's page, only the app's own style and content. Pure.
export const redesigns = t => {
  const line = /^\s*Redesign:\s*(yes|no)\b/im.exec(unquoted(t?.body))?.[1].toLowerCase();
  return line ? line === 'yes' : /\bredesign/i.test(unquoted(t?.title));
};
// A line `Restores: <the approved look or rule>` marks a small fix: it puts back a look the owner already approved, so it stays on the
// build job and merges with no question about its look. One that names nothing does not count, and `Owner review: yes` outranks it. Pure.
const NOTHING = /^(?:none|nothing|no|n\/a|na|tbd|-+|\?+|<[^>]*>)[.!]?$/i;
export const restores = t => {
  const named = /^\s*Restores:[ \t]*(.*)$/im.exec(String(t?.body ?? '').replace(/^\s*>.*$/gm, ''))?.[1].trim();
  return !!named && /\p{L}/u.test(named) && !NOTHING.test(named);
};
export const smallFix = t => restores(t) && !reviewYes(t);
export const rulesNoPick = t => { const s = unquoted(`${t?.title ?? ''}\n${t?.body ?? ''}`); return !reviewYes(t) && /\baudit/i.test(s) && NO_PICK.some(re => re.test(s)); };
// Is this ticket kept from the owner-review role? Its own text rules no pick, or its parent's does (a schedule files the next round
// of an audit from its parent) and its own text does not ask the owner.
export const noPick = (t, parent = null) => rulesNoPick(t) || (rulesNoPick(parent) && !asksOwner(t));

// The roles a ticket carries: its role record's, plus owner-review when its text asks the owner (asksOwner). A gate gets none.
// An audit ruled no pick (noPick) loses owner-review, also from its record.
export const withAsked = (roles = [], t, parent = null) => noPick(t, parent) ? roles.filter(r => r !== 'owner-review')
  : roles.includes('owner-review') || t?.kind === 'gate' || !asksOwner(t) ? roles : [...roles, 'owner-review'];
