import { CLOSED_TICKET } from '../../src/stage.mjs';
// The Linear queries a pull and a status write send. A pull asks for the issues and, with `withLinks`, the links changed since their own position in
// the same request: one call a pull, not two. With a cursor the pull asks only for issues updated at or after it; canceled ones come too, to map their stage.
export const FIELDS = `id identifier previousIdentifiers title description sortOrder priority createdAt updatedAt archivedAt trashed state{name type} parent{identifier} project{name}
  labels{nodes{name}} children(first:1){nodes{id}} inverseRelations{nodes{type issue{identifier state{type}}}}`;
export const issuesQuery = (n, withLinks) => `query($filter:IssueFilter,$after:String${withLinks ? ',$lf:DateTimeOrDuration' : ''}){${withLinks
    ? 'links:attachments(first:100,filter:{updatedAt:{gte:$lf}}){pageInfo{hasNextPage endCursor} nodes{updatedAt issue{id}}} ' : ''}issues(first:${n},after:$after,orderBy:updatedAt,filter:$filter,includeArchived:true){
  pageInfo{hasNextPage endCursor} nodes{${FIELDS}
  attachments(first:50){nodes{url createdAt}}}}}`; // the role-record links (src/roles.mjs) come with each issue the pull reads
// A link added or edited does not move its issue's updatedAt: the links changed since their own position name the issues to read again.
export const LINKS = `query($filter:AttachmentFilter,$after:String){attachments(first:100,after:$after,filter:$filter){pageInfo{hasNextPage endCursor}
  nodes{updatedAt issue{id}}}}`;

// The files an issue holds on Linear's upload host: links in its text, then its attachments. Each is { url, name }, one per address.
export const UPLOADS = 'uploads.linear.app';
export function filesOf({ description, attachments }) {
  const found = new Map(), add = (url, name) => { if (!found.has(url)) found.set(url, { url, name: name || url.split('?')[0].split('/').at(-1) }); };
  for (const m of String(description ?? '').matchAll(/(?:\[([^\]\n]*)\]\(<?)?(https:\/\/uploads\.linear\.app\/[^\s()<>"'\]]+)/g)) add(m[2], m[1]);
  for (const a of attachments?.nodes ?? []) if (String(a.url).startsWith(`https://${UPLOADS}/`)) add(a.url, a.title);
  return [...found.values()];
}

// Once at start (src/intake.mjs): each open ticket of the board that the tracker holds closed, found by number in pages of 100 per team and read as a pull
// reads it, so a ticket closed while the engine was down closes here. A normal tick never calls it.
export async function closedAmong({ db, teams, gql, toTicket }) {
  const open = db.tickets().filter(t => t.source === 'linear' && !CLOSED_TICKET.includes(t.intent)), events = [];
  for (const team of teams) {
    const nums = open.map(t => String(t.id).match(/^(.+)-(\d+)$/)).filter(m => m && m[1] === team).map(m => Number(m[2]));
    for (let k = 0; k < nums.length; k += 100) {
      for (let after = null, page; !page || after;) {
        page = (await gql(issuesQuery(100, false), { after, filter: { team: { key: { eq: team } }, number: { in: nums.slice(k, k + 100) }, state: { type: { in: ['completed', 'canceled'] } } } })).issues;
        for (const i of page.nodes) events.push({ source: 'linear', type: 'ticket.upsert', ticket: i.identifier, key: `linear:${i.identifier}:closed:${i.updatedAt}`, payload: toTicket(i) });
        after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      }
    }
  }
  return events;
}
