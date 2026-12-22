// The Linear tracker adapter: Linear holds what a ticket is, the engine holds what it does. It writes back only comments (each one marked) and, if
// configured, state moves. It never reads a comment (owner, 2026-12-10): answers live in the engine. The interface every tracker adapter follows is in
// README.md next to this file; what every tracker does the same way (rate limits, read position, statuses, write-once, push, ticket rules) is in core.mjs.
import { tickLine } from '../../src/stage.mjs';
import { rolesOf, withAsked, roleLink } from '../../src/roles.mjs';
import { stableId as idOf, statusMap, statusKey, ticketRules, ticketParts, fileLabels, filed, limitedClient, writeOnce, writeOrUpdate, outcomeScope, pullChanged, wholeEvery,
  pushStages, isBacklog, fitsOf, statusView, unpark, putFile } from './core.mjs';

const API = 'https://api.linear.app/graphql';
export const MARKER = '[outcome-factory]';

// Inbound: a Linear state maps to the ticket's intent by the config, then by Linear's own names and types (core.mjs statusMap), so a team with only Linear's
// default states needs no `states`: Todo and In Progress open, Backlog and Triage held (a "Triage" of any type), Done closed, Canceled and Duplicate cancelled.
// A state nothing maps is held and asked about once. The engine derives the stage from the intent and its runs, so "In Progress" never makes a ticket running;
// a state mapped to 'ready' starts a stopped ticket again. Outbound: each stage the map names moves the issue; null writes nothing. Waiting needs no state of its
// own: a wait on the owner is an open question, a wait on a ticket a blocked-by link. A stopped ticket goes to Canceled, so moving it back to an open state restarts it.
const DEFAULT_STATES = { in: { Triage: 'held', Backlog: 'held', Duplicate: 'stopped',
  unstarted: 'open', started: 'open', completed: 'done', canceled: 'stopped', duplicate: 'stopped', backlog: 'held', triage: 'held' },
  out: { ready: 'Todo', running: 'In Progress', done: 'Done', stopped: 'Canceled' } };
// A write by a name the team lacks fits each state of the same Linear type whose name holds no ticket (never Triage, blocked,
// review, waiting, hold: a ticket filed there would sit for ever). One fit is taken; two or more are an ask: nothing is written.
const TYPE_OF = { todo: 'unstarted', inprogress: 'started', done: 'completed', canceled: 'canceled', cancelled: 'canceled', backlog: 'backlog' };
const alike = (status, s) => s.type === TYPE_OF[statusKey(status)] && !/triage|block|review|wait|hold|pause/i.test(s.name);
export function linear({
  apiKey = process.env.LINEAR_API_KEY, team, fetchImpl = fetch, jobLabels = {}, defaultJob = 'build', gateTitles = [], gateLabels = [], minRemaining = 5, now = () => Date.now(),
  parentJob = 'review', // the job a parent ticket runs (the outcome review), so every outcome is reviewable
  outcomeFrom = 'project', // 'project' | 'parent' | 'team': where a ticket's outcome comes from; a conductor (parent) is one goal
  states = {}, pushFrom = 'now', repos = null, skipTitles = [], // repos: the known repo names, a ticket outside them is not work here; skipTitles: never built
  teamRepos = {}, // by team key: the repository a ticket with no repo: label lands in
  outcomes = null, // the outcome ids this install works; set, only those, new top-level outcomes and their child tickets are read
} = {}) {
  const teams = [team].flat().filter(Boolean), teamOfId = id => { const k = String(id ?? '').split('-')[0]; return teams.includes(k) ? k : teams[0]; };
  const rules = ticketRules({ jobLabels, defaultJob, skipTitles, gateTitles, gateLabels }), labelsOf = i => (i.labels?.nodes ?? []).map(l => l.name);
  // no project: no outcome, a standalone ticket (never the team key)
  const outcomeFor = i => (outcomeFrom === 'parent' ? i.parent?.identifier ?? i.identifier : outcomeFrom === 'team' ? teamOfId(i.identifier) : i.project?.name ?? null);
  const map = statusMap(DEFAULT_STATES, states);
  const call = limitedClient({ name: 'linear', url: API, headers: { authorization: apiKey }, fetchImpl, now, minRemaining,
    remainingHeader: 'x-ratelimit-requests-remaining', resetHeader: 'x-ratelimit-requests-reset',
    isLimited: (r, j) => r.status === 429 || !!j.errors?.some(e => e.extensions?.code === 'RATELIMITED'), errorsOf: j => j.errors?.map(e => e.message) ?? null });
  const gql = async (query, variables) => (await call({ query, variables })).data;
  const issueOf = async (id, fields) => (await gql(`query($id:String!){issue(id:$id){${fields}}}`, { id }))?.issue, uuid = async id => (await issueOf(id, 'id')).id;
  const mustIssue = async (id, fields) => (await issueOf(id, fields)) ?? (() => { throw new Error(`linear: no issue ${id}`); })();
  // A write with a stable id: a failure because an earlier try already made it (its answer was lost) counts as done (core.mjs writeOnce).
  const once = (mutation, variables, lookup, id) => writeOnce(() => gql(mutation, variables), async () => (await gql(`query($id:String!){${lookup}(id:$id){id}}`, { id }))?.[lookup]);
  // With a cursor the pull asks only for issues updated at or after it. Canceled issues come too, to map their stage.
  const FIELDS = `id identifier previousIdentifiers title description sortOrder priority createdAt updatedAt archivedAt state{name type} parent{identifier} project{name}
    labels{nodes{name}} children(first:1){nodes{id}} inverseRelations{nodes{type issue{identifier state{type}}}}`;
  // A pull asks for the issues and, in the same request, the links changed since their own position (`withLinks`): one call a pull, not two.
  const issuesQuery = (n, withLinks) => `query($filter:IssueFilter,$after:String${withLinks ? ',$lf:DateTimeOrDuration' : ''}){${withLinks
    ? 'links:attachments(first:100,filter:{updatedAt:{gte:$lf}}){pageInfo{hasNextPage endCursor} nodes{updatedAt issue{id}}} ' : ''}issues(first:${n},after:$after,orderBy:updatedAt,filter:$filter,includeArchived:true){
    pageInfo{hasNextPage endCursor} nodes{${FIELDS}
    attachments(first:50){nodes{url createdAt}}}}}`; // the role-record links (src/roles.mjs) come with each issue the pull reads
  // A link added or edited does not move its issue's updatedAt: the links changed since their own position name the issues to read again.
  const LINKS = `query($filter:AttachmentFilter,$after:String){attachments(first:100,after:$after,filter:$filter){pageInfo{hasNextPage endCursor}
    nodes{updatedAt issue{id}}}}`;
  // A change that moves no updatedAt (a rename, drag order, a removed link) is read within 15 minutes and at start.
  const whole = wholeEvery(15 * 60_000, now, 'linear:whole-at'), made = new Map();
  // A ticket the engine holds is in scope, and so is a ticket under one: an outcome the engine files (and its whole tree) is its own
  // work, listed in `outcomes` or not. A top-level issue made since the scope started is a new outcome, in scope with its tree.
  const scope = outcomeScope(outcomes, async id => {
    const i = await issueOf(id, 'parent{identifier} createdAt'); if (i?.createdAt) made.set(id, i.createdAt); return i?.parent?.identifier; }, id => made.get(id));
  const fresh = new Map(); // id -> { name, at }: the state a read or write just saw; a write to that same state within seconds sends nothing
  const wrote = new Map(); // id -> { ticket, at }: the ticket a write just returned; the read the push makes after it takes this once, within seconds
  const teamStates = {}, teamIds = {}, lastState = new Map(); // lastState: each issue's state at its newest read, for the push's stop sign
  // A label's id by name, created in the team when it is missing. Linear keeps one label of a name, whatever its case, across the
  // team and the whole workspace: a workspace label is used, because creating a team one beside it is refused as a duplicate.
  const labelId = async (teamId, name) => (await gql(`query($t:ID!,$n:String!){issueLabels(filter:{name:{eqIgnoreCase:$n},or:[{team:{id:{eq:$t}}},{team:{null:true}}]})
    {nodes{id}}}`, { t: teamId, n: name })).issueLabels.nodes[0]?.id
      ?? (await gql(`mutation($input:IssueLabelCreateInput!){issueLabelCreate(input:$input){issueLabel{id}}}`, { input: { teamId, name } })).issueLabelCreate.issueLabel.id;
  const teamIdOf = async key => (teamIds[key] ??= (await gql(`query($k:String!){teams(filter:{key:{eq:$k}}){nodes{id}}}`, { k: key })).teams.nodes[0]?.id)
    ?? (() => { throw new Error(`linear: no team ${key}`); })();
  const statesOf = async key => (teamStates[key] ??= (await gql(`query($team:String!){workflowStates(filter:{team:{key:{eq:$team}}}){nodes{id name type position}}}`,
    { team: key })).workflowStates.nodes.sort((a, b) => (a.position ?? 0) - (b.position ?? 0)));
  async function stateFor(name, key = teams[0]) { const all = await statesOf(key), f = fitsOf(all, name, alike); return f.length === 1 ? all.find(s => s.name === f[0]) : undefined; }
  const stateId = async (name, key) => (await stateFor(name, key))?.id;
  // One label of a kind (repo:, stream:) on an issue: made when missing; any other label of that kind goes.
  async function setOne(issueId, kind, value) {
    const issue = await mustIssue(issueId, 'id team{id} labels{nodes{id name}}');
    const want = await labelId(issue.team.id, `${kind}${value}`);
    const kept = (issue.labels?.nodes ?? []).filter(l => !String(l.name).toLowerCase().startsWith(kind)).map(l => l.id);
    await gql(`mutation($i:String!,$l:[String!]!){issueUpdate(id:$i,input:{labelIds:$l}){success}}`, { i: issue.id, l: [...kept, want] });
  }
  const api = {
    async statuses() { // Settings > Statuses, read now; saved overrides apply at once
      for (const k of teams) delete teamStates[k];
      return statusView(map, (await Promise.all(teams.map(async k => (await statesOf(k)).map(s => ({ ...s, team: k }))))).flat(), alike);
    },
    // The label names a ticket in the team may carry (the team's and the workspace's), read now: the filing check names a
    // repo: label the team lacks before anything is filed (scripts/check-filing.mjs --draft).
    async labels(key = teams[0]) {
      const names = [];
      for (let after = null, page; !page || after;) {
        page = (await gql(`query($k:String!,$after:String){issueLabels(first:250,after:$after,filter:{or:[{team:{key:{eq:$k}}},{team:{null:true}}]}){
          pageInfo{hasNextPage endCursor} nodes{name}}}`, { k: key, after })).issueLabels;
        names.push(...page.nodes.map(l => l.name));
        after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      }
      return { team: key, labels: names };
    },
    setStates: s => map.set(s), name: 'linear', stage: 'stable', maintainer: 'Outcome Factory maintainers', pollSeconds: 10, parentJob, defaultJob,
    repoFallback: id => teamRepos[teamOfId(id)] ?? null,
    toTicket(i) {
      // closed (done or cancelled) in the tracker: one the board never read holds nothing (src/router.mjs)
      const blocks = i.inverseRelations.nodes.filter(r => r.type === 'blocks'), blockers = blocks.map(r => r.issue.identifier);
      const closedBlockers = blocks.filter(r => ['completed', 'canceled'].includes(r.issue.state?.type)).map(r => r.issue.identifier);
      const gone = !!(i.archivedAt || i.removed), labels = labelsOf(i);
      const { repo, job, head, tail } = ticketParts({ title: i.title, body: i.description, labels, kids: i.children?.nodes?.length, parent: i.parent,
        teamRepo: teamRepos[teamOfId(i.identifier)], state: i.state, gone, rules, map, repos, parentJob });
      return { id: i.identifier, title: i.title, ...(i.updatedAt ? { seen: i.updatedAt } : {}), team: String(i.identifier).split('-')[0], ...(repo ? { repo } : {}),
        ...(i.description != null ? { body: String(i.description).slice(0, 100_000) } : {}) /* the schema's cap; real descriptions run past it */,
        parent: i.parent?.identifier ?? null, blockers, closedBlockers, labels,
        ...(i.attachments ? { roles: rolesOf(i.attachments.nodes) } : {}) /* a read with no links (a webhook) leaves the stored roles */,
        rank: -i.sortOrder, priority: i.priority ?? 0, outcome: outcomeFor(i), job,
        signed: !gone && isBacklog(i.state) && head /* a sign is on an outcome only; every read sets it, so a move out of Backlog lifts it */, ...tail };
    },
    async pull(db) {
      const at = new Date(now()).toISOString(); scope.start(db, 'linear', at); if (db && db.kv('linear:unpark-from') === null) db.kv('linear:unpark-from', at);
      const missing = scope.missing(db), full = whole.due(db) || scope.whole(missing);
      // A whole read once the engine has a read position covers the open tickets only (1,000 to 2,000 of ten thousand): a ticket that closed moved
      // its updatedAt, so the position read it; the whole read is for the changes that move no updatedAt, and those do not matter on a closed ticket.
      const thin = full && db?.kv('linear:since') != null; let early = null;
      return pullChanged({ db, name: 'linear', full,
        async page(since, after, ids) { // ids: the issues whose links changed
          const first = !!since && !after && !ids, from = first ? db?.kv('linear:links-since') ?? since : null;
          const data = await gql(issuesQuery(thin ? 250 : 100, first), { after, ...(first ? { lf: from } : {}), filter: { team: { key: teams.length > 1 ? { in: teams } : { eq: teams[0] } },
            ...(ids ? { id: { in: ids } } : since ? { updatedAt: { gte: since } } : thin ? { state: { type: { nin: ['completed', 'canceled'] } } } : {}) } });
          if (first && data.links && !data.links.pageInfo?.hasNextPage) early = { from, links: data.links.nodes ?? [] };
          return { items: data.issues.nodes, next: data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : null };
        },
        async linked(from) {
          const links = []; let after = null;
          if (early && early.from === from) { links.push(...early.links); early = null; } // came with the first page: no second call
          else do { const a = (await gql(LINKS, { filter: { updatedAt: { gte: from } }, after }))?.attachments; links.push(...(a?.nodes ?? []));
            after = a?.pageInfo?.hasNextPage ? a.pageInfo.endCursor : null; } while (after);
          return { newest: links.map(l => l.updatedAt).sort().at(-1) ?? null, ids: [...new Set(links.map(l => l.issue?.id).filter(Boolean))] };
        },
        async visit(i, since) {
          for (const was of i.previousIdentifiers ?? []) if (db?.renumber(was, i.identifier)) db.kvDelete(`linear:hash:${was}`); // a team move's new number takes the old ticket (db renumber)
          // A full read leaves out a cancelled or archived issue the engine never held; one it holds is read, so it closes here too.
          if (!since && (i.archivedAt || ['canceled', 'duplicate'].includes(i.state?.type)) && !scope.known(db, i.identifier)) return null;
          // A scoped install keeps only its own outcomes (listed, held or new) and their tickets: older goals on the team are not its
          // work. An Urgent issue (priority 1) needs no outcome: it always comes in.
          if (i.createdAt) made.set(i.identifier, i.createdAt);
          if (i.priority !== 1 && !(await scope.has(i.identifier, i.parent?.identifier, db))) return null;
          i = await unpark({ db, name: 'linear', issue: i, map, moveTo: api.moveTo,
            moved: async () => (await issueOf(i.id, 'history(first:50){nodes{fromState{id}}}')).history.nodes.some(h => h.fromState) });
          return [{ source: 'linear', type: 'ticket.upsert', ticket: i.identifier, payload: api.toTicket(i) }]; // the key is its content (core.mjs)
        },
        onCommit() { if (full) { whole.done(db); scope.read(missing); } },
      });
    },
    // The webhook door at /hooks/linear: Linear signs the body in this header, and a timestamp in the body (an old one is a replay). The issue
    // goes through toTicket (job labels, state map), so a webhook and a pull make the same ticket. A webhook carries no blockers: they stay.
    hook: {
      name: 'linear', signature: h => h['linear-signature'],
      event(body, { db, now = Date.now }) {
        if (typeof body.webhookTimestamp !== 'number' || Math.abs(now() - body.webhookTimestamp) > 60_000) return { refuse: 'stale' };
        const d = body.data; if (!d) return null;
        if (body.type === 'Issue' && ['create', 'update', 'remove'].includes(body.action)) {
          const removed = body.action === 'remove';
          if (d.id && d.identifier) db.kv(`linear-id:${d.id}`, d.identifier);
          const parent = d.parent?.identifier ?? (d.parentId ? db.kv(`linear-id:${d.parentId}`) : null);
          // A webhook carries no children: a parent the engine knows (it has a child) stays a parent, so it keeps its review job.
          const kids = d.identifier ? db.children(d.identifier).length : 0;
          const issue = { ...d, ...(removed ? { removed } : {}), project: d.project ?? null, parent: parent ? { identifier: parent } : null,
            inverseRelations: { nodes: [] }, labels: { nodes: d.labels ?? [] }, children: { nodes: kids ? [{ id: 'known' }] : [] } };
          const { blockers, closedBlockers, parent: _, ...t } = api.toTicket(issue);
          // A removal keeps its own key: the last update of the same issue shares its updatedAt.
          return { key: `linear:${d.identifier}:${d.updatedAt}${removed ? ':removed' : ''}`, source: 'linear', type: 'ticket.upsert', ticket: d.identifier,
            payload: { ...t, ...(parent ? { parent } : {}) } };
        }
        return null; // a comment, or anything else: never read
      },
    },
    async webhook(url, secret) {
      for (const key of teams)
        await gql(`mutation($input:WebhookCreateInput!){webhookCreate(input:$input){success}}`, { input: { url, secret, teamId: await teamIdOf(key), resourceTypes: ['Issue'] } });
    },
    async create({ title, body, parent, teamFrom = null, blockers = [], job = null, kind = 'work', key, repo = null, stream = null, roles = [] }) {
      const team = teamOfId(parent ?? teamFrom), teamId = await teamIdOf(team);
      // repo: the repository the ticket belongs to, as the `repo:` label toTicket reads back (a gate has none); stream: its work stream.
      const labelIds = []; for (const name of fileLabels({ kind, job, repo, stream, defaultJob, gateLabels })) labelIds.push(await labelId(teamId, name));
      // Only the owner parks (2026-12-13): every ticket is filed in To Do, so it starts; a team with no such state refuses.
      const startId = await stateId(map.out.ready ?? 'Todo', team);
      if (!startId) throw Object.assign(new Error(`linear: team ${team} has no To Do state to file ${title} in`), { kind: 'fatal' });
      const input = { teamId, title, stateId: startId, ...(labelIds.length ? { labelIds } : {}), ...(body ? { description: body } : {}),
        ...(parent ? { parentId: await uuid(parent) } : {}) }, id = idOf(key);
      const made = await once(`mutation($input:IssueCreateInput!){issueCreate(input:$input){issue{id identifier}}}`, { input: { ...input, id } }, 'issue', id);
      const issueId = made?.issueCreate.issue.id ?? id;
      // roles: the role record is a link on the issue (src/roles.mjs), written for a ticket filed with roles (owner-review: his look).
      if (roles.length && kind !== 'gate') await once(`mutation($input:AttachmentCreateInput!){attachmentCreate(input:$input){success}}`,
        { input: { id: idOf(`${key}:role`), issueId, ...roleLink(key, roles) } }, 'attachment', idOf(`${key}:role`));
      for (const b of blockers) await once(`mutation($id:String!,$a:String!,$b:String!){issueRelationCreate(input:{id:$id,issueId:$a,relatedIssueId:$b,type:blocks}){success}}`,
        { id: idOf(`${key}:blocks:${b}`), a: await uuid(b), b: issueId }, 'issueRelation', idOf(`${key}:blocks:${b}`));
      return filed(api.toTicket(await issueOf(made?.issueCreate.issue.identifier ?? id, FIELDS)), job, kind);
    },
    // Put a block: a "blocks" relation from blocker to blocked (a repeat changes nothing).
    async block(blocker, blocked) {
      const issue = await issueOf(blocker, 'relations{nodes{type relatedIssue{identifier}}}');
      if ((issue?.relations?.nodes ?? []).some(r => r.type === 'blocks' && r.relatedIssue?.identifier === blocked)) return;
      await gql(`mutation($a:String!,$b:String!){issueRelationCreate(input:{issueId:$a,relatedIssueId:$b,type:blocks}){success}}`, { a: await uuid(blocker), b: await uuid(blocked) });
    },
    async unblock(blocker, blocked) {
      for (const r of (await issueOf(blocker, 'relations{nodes{id type relatedIssue{identifier}}}'))?.relations?.nodes ?? [])
        if (r.type === 'blocks' && r.relatedIssue?.identifier === blocked) await gql(`mutation($id:String!){issueRelationDelete(id:$id){success}}`, { id: r.id });
    },
    // The issue's description replaced (a reused outcome gains new Done-when lines), or its title (a line's key put in it).
    async updateBody(issueId, body) { await gql(`mutation($i:String!,$d:String!){issueUpdate(id:$i,input:{description:$d}){success}}`, { i: issueId, d: body }); },
    async setTitle(issueId, title) { await gql(`mutation($i:String!,$t:String!){issueUpdate(id:$i,input:{title:$t}){success}}`, { i: issueId, t: title }); },
    // The issue moved under another parent (a nit that moves to the outcome that needs it, src/wait-link.mjs).
    async setParent(issueId, parent) { await gql(`mutation($i:String!,$p:String!){issueUpdate(id:$i,input:{parentId:$p}){success}}`, { i: issueId, p: await uuid(parent) }); },
    async deadline(issueId, at) { // the SLA Linear marks breached by itself
      const iso = t => (at == null ? null : new Date(t).toISOString());
      await gql(`mutation($i:String!,$b:DateTime,$s:DateTime){issueUpdate(id:$i,input:{slaBreachesAt:$b,slaStartedAt:$s}){success}}`, { i: issueId, b: iso(at), s: iso(now()) });
    },
    async tick(issueId, line, text) {
      const body = tickLine((await issueOf(issueId, 'description'))?.description, line, text);
      if (body !== null) await gql(`mutation($i:String!,$d:String!){issueUpdate(id:$i,input:{description:$d}){success}}`, { i: issueId, d: body });
    },
    async attach(issueId, { name, type, data }) { // a file from the app (src/attachments.mjs): Linear's upload address, the bytes, then a link on the issue
      const u = (await gql(`mutation($t:String!,$n:String!,$s:Int!){fileUpload(contentType:$t,filename:$n,size:$s){uploadFile{uploadUrl assetUrl headers{key value}}}}`,
        { t: type, n: name, s: data.length }))?.fileUpload?.uploadFile;
      await putFile(fetchImpl, u?.uploadUrl, { type, data, headers: u?.headers });
      await gql(`mutation($i:String!,$t:String!,$u:String!){attachmentCreate(input:{issueId:$i,title:$t,url:$u}){success}}`, { i: issueId, t: name, u: u.assetUrl });
      return u.assetUrl;
    },
    async comment(issueId, body, key) {
      const text = body.startsWith(MARKER) ? body : `${MARKER} ${body}`, id = idOf(key);
      return writeOrUpdate(() => gql(`mutation($id:String!,$i:String!,$b:String!){commentCreate(input:{id:$id,issueId:$i,body:$b}){success}}`, { id, i: issueId, b: text }),
        async () => (await gql(`query($id:String!){comment(id:$id){id}}`, { id }))?.comment,
        () => gql(`mutation($id:String!,$b:String!){commentUpdate(id:$id,input:{body:$b}){success}}`, { id, b: text }));
    },
    // The newest comment a person wrote since `since` (ms), the engine's marked ones left out: only shown (src/hand-park.mjs), never read as input.
    async lastComment(issueId, since) { const c = ((await issueOf(issueId, 'comments(last:50){nodes{body createdAt}}'))?.comments?.nodes ?? []).filter(c => !String(c.body ?? '').startsWith(MARKER) && Date.parse(c.createdAt) >= since)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1); return c ? { text: c.body, at: Date.parse(c.createdAt) } : null; },
    // The roles of a ticket, read now from its role-record links (src/roles.mjs). A read that fails throws: the caller never
    // takes a ticket that was not read for one with no role. A ticket filed by hand whose text asks the owner has owner-review too.
    async roles(issueId) {
      const issue = await mustIssue(issueId, 'title description attachments(first:100){nodes{url createdAt}}');
      return withAsked(rolesOf(issue.attachments?.nodes), { title: issue.title, body: issue.description });
    },
    // The ticket's repository as its repo:<name> label (src/unstick.mjs: a repository the engine took for it). The label is made
    // when missing; another repo: label on the ticket goes, so toTicket reads one repository back.
    async setRepo(issueId, repo) { await setOne(issueId, 'repo:', repo); },
    // The ticket's work stream as its stream:<id> label (src/unstick.mjs: the owner's answer, or a moved config list), the same way.
    async setStream(issueId, stream) { await setOne(issueId, 'stream:', stream); },
    async moveTo(issueId, stateName) {
      const st = await stateFor(stateName, teamOfId(issueId));
      if (!st) return false;
      const seen = fresh.get(issueId); // the push read the issue a moment ago: one already in that state is not written again
      if (seen && seen.name === st.name && now() - seen.at < 5000) { if (seen.ticket) wrote.set(issueId, { ticket: seen.ticket, at: now() }); return true; }
      const r = await gql(`mutation($i:String!,$s:String!){issueUpdate(id:$i,input:{stateId:$s}){success issue{${FIELDS} attachments(first:50){nodes{url createdAt}}}}}`, { i: issueId, s: st.id });
      const i = r?.issueUpdate?.issue; // the write answers with the issue as a read gives it: the read after it is not made
      if (i?.state) { lastState.set(issueId, i.state); fresh.set(issueId, { name: i.state.name, at: now() }); wrote.set(issueId, { ticket: api.toTicket(i), at: now() }); }
      return true;
    },
    // One issue read now, as a pull reads it: a status write reads its ticket before and after (core.mjs). Null when there is none.
    async read(id) {
      const w = wrote.get(id); wrote.delete(id); if (w && now() - w.at < 2000) return w.ticket;
      const i = await issueOf(id, `${FIELDS} attachments(first:50){nodes{url createdAt}}`); lastState.set(id, i?.state ?? null); const t = i ? api.toTicket(i) : null; if (i?.state) fresh.set(id, { name: i.state.name, at: now(), ticket: t }); return t; },
    push(db) { // the stop comment goes through `this`, so a wrapper on comment (the outbound screen) sees it
      return pushStages({ db, name: 'linear', out: map.out, intentOut: DEFAULT_STATES.out, pushFrom, scopeOf: teamOfId, moveTo: api.moveTo, read: api.read,
        comment: (...a) => this.comment(...a), fits: async (id, st) => fitsOf(await statesOf(teamOfId(id)), st, alike), statusOf: async id => (await issueOf(id, 'state{name}'))?.state?.name,
        inBacklog: async id => { if (!lastState.has(id)) await api.read(id); return isBacklog(lastState.get(id)); } });
    },
  };
  return api;
}
