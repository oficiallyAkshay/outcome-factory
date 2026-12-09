// A ticket's roles, read from its role record. The Nirman board keeps the record as a link attachment on the issue:
// https://nirman-role.invalid/1/<id>?roles=<a,b>[&...]&at=<ms>. The link Linear made last is the whole record (a newer link
// without a role ends it). The engine only reads it: it never writes one. Pure.
export const ROLE_HOST = 'https://nirman-role.invalid/';

// The roles that make an audit ticket's findings go to the owner as a pick before anything is filed (owner, 2026-12-09).
export const PICK_ROLES = Object.freeze(['audit-pick', 'owner-review']);

const written = url => Number(/[?&]at=(\d+)/.exec(url)?.[1] ?? 0);

// links: [{ url, createdAt }] as Linear gives them. Any link off the role host is not a role link. Returns the roles of the newest.
export function rolesOf(links = []) {
  const mine = (links ?? []).filter(l => String(l?.url ?? '').startsWith(ROLE_HOST));
  if (!mine.length) return [];
  const time = l => Date.parse(l.createdAt) || 0;
  const newest = mine.reduce((a, b) => ((time(b) - time(a)) || (written(b.url) - written(a.url))) > 0 ? b : a);
  const query = String(newest.url).split('?')[1]?.split('#')[0] ?? '';
  const list = query.split('&').map(p => p.split('=')).find(([k]) => k === 'roles')?.[1] ?? '';
  try { return decodeURIComponent(list).split(',').map(s => s.trim()).filter(Boolean); } catch { return []; }
}

export const isPickGated = roles => (roles ?? []).some(r => PICK_ROLES.includes(r));
