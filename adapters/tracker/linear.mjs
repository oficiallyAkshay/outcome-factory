// The Linear tracker adapter: Linear holds what a ticket is, the engine holds what it does. It writes back only
// comments (each one marked) and, if configured, state moves. It never reads a comment (owner, 2026-12-10): answers live in the engine.
// The interface every tracker adapter follows is in README.md next to this file; what every tracker does the same way (rate limits, read position, statuses, write-once, push) is in core.mjs.
import { tickLine } from '../../src/stage.mjs';
import { rolesOf, withAsked, ROLE_HOST } from '../../src/roles.mjs';
import { stableId as idOf, statusMap, statusKey, ticketRules, limitedClient, writeOnce, outcomeScope, pullChanged, wholeEvery, pushStages, isBacklog, fitsOf, statusView, unpark, putFile } from './core.mjs';

const API = 'https://api.linear.app/graphql';
export const MARKER = '[outcome-factory]';

// Inbound: a Linear state maps to the ticket's intent by the config, then by Linear's own names and types (core.mjs statusMap), so a
// team with only Linear's default states needs no `states`: Todo and In Progress open, Backlog and Triage held (a "Triage" of any
// type), Done closed, Canceled and Duplicate cancelled. A state nothing maps is held and asked about once. The engine derives the
// stage from the intent and its runs, so "In Progress" never makes a ticket running; a state mapped to 'ready' starts a stopped
// ticket again. Outbound: each stage the map names moves the issue; null writes nothing. Waiting needs no state of its own: a wait
// on the owner is an open question, a wait on a ticket a blocked-by link. A stopped ticket goes to Canceled, so moving it back to an open state restarts it.
const DEFAULT_STATES = { in: { Triage: 'held', Backlog: 'held', Duplicate: 'stopped',
  unstarted: 'open', started: 'open', completed: 'done', canceled: 'stopped', duplicate: 'stopped', backlog: 'held', triage: 'held' },
  out: { ready: 'Todo', running: 'In Progress', done: 'Done', stopped: 'Canceled' } };
// A write by a name the team lacks fits each state of the same Linear type whose name holds no ticket (never Triage, blocked,
// review, waiting, hold: a ticket filed there would sit for ever). One fit is taken; two or more are an ask: nothing is written.
const TYPE_OF = { todo: 'unstarted', inprogress: 'started', done: 'completed', canceled: 'canceled', cancelled: 'canceled', backlog: 'backlog' };
const alike = (status, s) => s.type === TYPE_OF[statusKey(status)] && !/triage|block|review|wait|hold|pause/i.test(s.name);

export function linear({
  apiKey = process.env.LINEAR_API_KEY, team, fetchImpl = fetch,
  jobLabels = {}, defaultJob = 'build', parentJob = 'review', // parentJob: the job a parent ticket runs (the outcome review), so every outcome is reviewable
  outcomeFrom = 'project', // 'project' | 'parent' | 'team': where a ticket's outcome comes from; a conductor (parent) is one goal
  states = {}, pushFrom = 'now', repos = null, // repos: the known repo names; a ticket outside them is not work here
  teamRepos = {}, // by team key: the repository a ticket with no repo: label lands in
  skipTitles = [], // title patterns never built
  gateTitles = [], gateLabels = [],
  // commenters: an older config's list of accounts whose comments answered; comments are never read now, so it is accepted and ignored.
  outcomes = null, // outcomes: the outcome ids this install works; set, only those, new top-level outcomes and their child tickets are read
  minRemaining = 5, now = () => Date.now(),
} = {}) {
  const teams = [team].flat().filter(Boolean);
  function teamOfId(id) { const k = String(id ?? '').split('-')[0]; return teams.includes(k) ? k : teams[0]; }
  const rules = ticketRules({ jobLabels, defaultJob, skipTitles, gateTitles, gateLabels });
  const labelsOf = i => (i.labels?.nodes ?? []).map(l => l.name);
  const outcomeFor = i => (outcomeFrom === 'parent' ? i.parent?.identifier ?? i.identifier : outcomeFrom === 'team' ? teamOfId(i.identifier) : i.project?.name ?? null); // no project: no outcome, a standalone ticket (never the team key)
  const map = statusMap(DEFAULT_STATES, states);
  const call = limitedClient({ name: 'linear', url: API, headers: { authorization: apiKey }, fetchImpl, now, minRemaining,
    remainingHeader: 'x-ratelimit-requests-remaining', resetHeader: 'x-ratelimit-requests-reset',
    isLimited: (r, j) => r.status === 429 || !!j.errors?.some(e => e.extensions?.code === 'RATELIMITED'), errorsOf: j => j.errors?.map(e => e.message) ?? null });
  const gql = async (query, variables) => (await call({ query, variables })).data;
  // A write with a stable id: when it fails because an earlier try already made it (its answer was lost), the lookup finds it and the write counts as done; any other failure stands.
  const once = (mutation, variables, lookup, id) => writeOnce(() => gql(mutation, variables), async () => (await gql(`query($id:String!){${lookup}(id:$id){id}}`, { id }))?.[lookup]);
  // With a cursor the pull asks only for issues updated at or after it. Canceled issues come too, to map their stage.
  const FIELDS = `id identifier previousIdentifiers title description sortOrder priority createdAt updatedAt archivedAt state{name type} parent{identifier} project{name}
    labels{nodes{name}} children(first:1){nodes{id}} inverseRelations{nodes{type issue{identifier state{type}}}}`;
  const ISSUES = `query($filter:IssueFilter,$after:String){issues(first:100,after:$after,orderBy:updatedAt,filter:$filter,includeArchived:true){
    pageInfo{hasNextPage endCursor} nodes{${FIELDS}
    attachments(first:50){nodes{url createdAt}}}}}`; // the role-record links (src/roles.mjs) come with each issue the pull reads
  // A link added or edited does not move its issue's updatedAt: the links changed since their own position name the issues to read again.
  const LINKS = `query($filter:AttachmentFilter,$after:String){attachments(first:100,after:$after,filter:$filter){pageInfo{hasNextPage endCursor} nodes{updatedAt issue{id}}}}`;
  const whole = wholeEvery(15 * 60_000, now); // a change that moves no updatedAt (a rename, drag order, a removed link) is read within 15 minutes and at start
  // A ticket the engine already holds is in scope, and so is a ticket under one: an outcome the engine files (and its whole tree) is its own work, whether or not the config lists it in `outcomes`. A top-level issue made since the scope started is a new outcome: in scope with its tree (core.mjs outcomeScope).
  const made = new Map();
  const scope = outcomeScope(outcomes, async id => { const i = (await gql(`query($id:String!){issue(id:$id){parent{identifier} createdAt}}`, { id })).issue; if (i?.createdAt) made.set(id, i.createdAt); return i?.parent?.identifier; }, id => made.get(id));
  const teamStates = {}, teamIds = {}, lastState = new Map(); // lastState: each issue's state at its newest read, for the push's stop sign
  // A label's id by name, created in the team when it is missing. Linear keeps one label of a name, whatever its case, across the
  // team and the whole workspace: a workspace label is used, because creating a team one beside it is refused as a duplicate.
  async function labelId(teamId, name) {
    return (await gql(`query($t:ID!,$n:String!){issueLabels(filter:{name:{eqIgnoreCase:$n},or:[{team:{id:{eq:$t}}},{team:{null:true}}]}){nodes{id}}}`, { t: teamId, n: name })).issueLabels.nodes[0]?.id
      ?? (await gql(`mutation($input:IssueLabelCreateInput!){issueLabelCreate(input:$input){issueLabel{id}}}`, { input: { teamId, name } })).issueLabelCreate.issueLabel.id;
  }
  async function teamIdOf(key) {
    const id = teamIds[key] ??= (await gql(`query($k:String!){teams(filter:{key:{eq:$k}}){nodes{id}}}`, { k: key })).teams.nodes[0]?.id;
    if (!id) throw new Error(`linear: no team ${key}`);
    return id;
  }
  const statesOf = async key => (teamStates[key] ??= (await gql(`query($team:String!){workflowStates(filter:{team:{key:{eq:$team}}}){nodes{id name type position}}}`, { team: key })).workflowStates.nodes.sort((a, b) => (a.position ?? 0) - (b.position ?? 0)));
  async function stateId(name, key = teams[0]) {
    const all = await statesOf(key), f = fitsOf(all, name, alike);
    return f.length === 1 ? all.find(s => s.name === f[0]).id : undefined;
  }
  const api = {
    include: ids => scope.include(ids),
    async statuses() { for (const k of teams) delete teamStates[k]; return statusView(map, (await Promise.all(teams.map(async k => (await statesOf(k)).map(s => ({ ...s, team: k }))))).flat(), alike); }, setStates: s => map.set(s), // Settings > Statuses, read now; saved overrides apply at once
    name: 'linear', stage: 'stable', maintainer: 'Outcome Factory maintainers', pollSeconds: 10, parentJob, defaultJob, repoFallback: id => teamRepos[teamOfId(id)] ?? null,
    toTicket(i) {
      const blocks = i.inverseRelations.nodes.filter(r => r.type === 'blocks'), blockers = blocks.map(r => r.issue.identifier), closedBlockers = blocks.filter(r => ['completed', 'canceled'].includes(r.issue.state?.type)).map(r => r.issue.identifier); // closed (done or cancelled) in the tracker: one the board never read holds nothing (src/router.mjs)
      const gone = !!(i.archivedAt || i.removed);
      const stage = gone ? 'stopped' : map.stageOf(i.state);
      const repoLabels = (i.labels?.nodes ?? []).map(l => l.name).filter(n => n.startsWith('repo:')).map(n => n.slice(5));
      const gate = !i.children?.nodes?.length && !!i.parent && rules.isGate(i.title, labelsOf(i));
      // An outcome head the board wrote as "Parent: ..." with Done-when lines and no child yet has no ticket to build: it runs the outcome review at once,
      // which files its tickets (not only after children finish). A title pattern that skips such tickets does not skip it.
      const bareHead = !i.children?.nodes?.length && !gate && /^\s*parent:/i.test(i.title ?? '') && /^\s*(#+\s*)?done when\b/im.test(i.description ?? ''); // An outcome's repository is its own repo: label only, never the team default: with none it goes to the catch-all lane (src/router.mjs).
      const refused = repoLabels.length > 1 && !(i.children?.nodes?.length || bareHead) ? `two repo labels: ${repoLabels.join(', ')}` : null; // An outcome may name several repositories (src/router.mjs places it by them); a ticket to build names one.
      const repo = repoLabels.length > 1 ? undefined : repoLabels[0] ?? (i.children?.nodes?.length || bareHead ? undefined : teamRepos[teamOfId(i.identifier)]);
      return { id: i.identifier, title: i.title, ...(i.updatedAt ? { seen: i.updatedAt } : {}), team: String(i.identifier).split('-')[0], ...(repo ? { repo } : {}), ...(i.description != null ? { body: String(i.description).slice(0, 100_000) } : {}) /* the schema's cap; real descriptions run past it */, parent: i.parent?.identifier ?? null, blockers, closedBlockers, labels: labelsOf(i), ...(i.attachments ? { roles: rolesOf(i.attachments.nodes) } : {}) /* a read with no links (a webhook) leaves the stored roles */, rank: -i.sortOrder, priority: i.priority ?? 0,
        outcome: outcomeFor(i), job: i.children?.nodes?.length || bareHead ? parentJob /* a parent is an outcome: it is reviewed, never built */ : gate || refused || rules.skipped(i.title) || (repos && repo && !repos.includes(repo)) ? null /* a missing repo is not an unknown one: src/unstick.mjs finds it or asks */ : rules.jobOf(labelsOf(i)),
        signed: !gone && isBacklog(i.state) && !!(i.children?.nodes?.length || bareHead) /* a sign is on an outcome only; every read sets it, so a move out of Backlog lifts it */,
        ...(rules.gated ? { kind: gate ? 'gate' : 'work' } : {}), intent: i.state?.type === 'canceled' ? 'cancelled' /* Canceled and Duplicate: closed for good, whatever the config maps them to */ : map.intentOf(stage), ...(stage === 'ready' ? { stage } : {}), ...(refused ? { refused } : {}), ...(!gone && map.unmapped(i.state) ? { unmapped: map.unmapped(i.state) } : {}) };
    },
    async pull(db) {
      const at = new Date(now()).toISOString();
      scope.start(db, 'linear', at); if (db && db.kv('linear:unpark-from') === null) db.kv('linear:unpark-from', at);
      const missing = scope.missing(db), full = whole.due() || scope.whole(missing);
      return pullChanged({ db, name: 'linear', full,
        async page(since, after, ids) { // ids: the issues whose links changed
          const filter = { team: { key: teams.length > 1 ? { in: teams } : { eq: teams[0] } }, ...(ids ? { id: { in: ids } } : since ? { updatedAt: { gte: since } } : {}) };
          const { issues } = await gql(ISSUES, { filter, after });
          return { items: issues.nodes, next: issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null };
        },
        async linked(from) {
          const links = []; let after = null;
          do { const a = (await gql(LINKS, { filter: { updatedAt: { gte: from } }, after }))?.attachments; links.push(...(a?.nodes ?? [])); after = a?.pageInfo?.hasNextPage ? a.pageInfo.endCursor : null; } while (after);
          return { newest: links.map(l => l.updatedAt).sort().at(-1) ?? null, ids: [...new Set(links.map(l => l.issue?.id).filter(Boolean))] };
        },
        async visit(i, since) {
          for (const was of i.previousIdentifiers ?? []) if (db?.renumber(was, i.identifier)) db.kvDelete(`linear:hash:${was}`); // a team move gives a new number: the old ticket moves to it (src/db.mjs renumber), at any pull and the whole read of a start
          // A full read leaves out a cancelled or archived issue the engine never held; one it holds is read, so it closes here too.
          if (!since && (i.archivedAt || ['canceled', 'duplicate'].includes(i.state?.type)) && !scope.known(db, i.identifier)) return null;
          // A scoped install keeps only its own outcomes (listed, held or new) and their tickets: older goals on the team are not its work. An Urgent issue (priority 1) needs no outcome: it always comes in.
          if (i.createdAt) made.set(i.identifier, i.createdAt);
          if (i.priority !== 1 && !(await scope.has(i.identifier, i.parent?.identifier, db))) return null;
          i = await unpark({ db, name: 'linear', issue: i, map, moveTo: api.moveTo, moved: async () => (await gql(`query($id:String!){issue(id:$id){history(first:50){nodes{fromState{id}}}}}`, { id: i.id })).issue.history.nodes.some(h => h.fromState) });
          return [{ source: 'linear', type: 'ticket.upsert', ticket: i.identifier, payload: api.toTicket(i) }]; // the key is its content (core.mjs)
        },
        onCommit() { if (full) { whole.done(); scope.read(missing); } },
      });
    },
    // The webhook door at /hooks/linear: Linear signs the body in this header, and a timestamp in the body (an old one
    // is a replay). The issue goes through toTicket (job labels, state map), so a webhook and a pull make the same
    // ticket. A webhook carries no blockers, so it leaves them as they are.
    hook: {
      name: 'linear', signature: h => h['linear-signature'],
      event(body, { db, now = Date.now }) {
        if (typeof body.webhookTimestamp !== 'number' || Math.abs(now() - body.webhookTimestamp) > 60_000) return { refuse: 'stale' };
        const d = body.data;
        if (!d) return null;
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
          return { key: `linear:${d.identifier}:${d.updatedAt}${removed ? ':removed' : ''}`, source: 'linear', type: 'ticket.upsert', ticket: d.identifier, payload: { ...t, ...(parent ? { parent } : {}) } };
        }
        return null; // a comment, or anything else: never read
      },
    },
    async webhook(url, secret) {
      for (const key of teams) {
        const teamId = await teamIdOf(key);
        await gql(`mutation($input:WebhookCreateInput!){webhookCreate(input:$input){success}}`, { input: { url, secret, teamId, resourceTypes: ['Issue'] } });
      }
    },
    async create({ title, body, parent, teamFrom = null, blockers = [], job = null, kind = 'work', key, repo = null, roles = [] }) {
      const uuid = async ident => (await gql(`query($id:String!){issue(id:$id){id}}`, { id: ident })).issue.id;
      const team = teamOfId(parent ?? teamFrom);
      const teamId = await teamIdOf(team);
      const label = name => labelId(teamId, name);
      let labelIds;
      if (kind === 'gate') { if (gateLabels.length) labelIds = [await label(gateLabels[0])]; job = null; }
      else if (job && job !== defaultJob) labelIds = [await label(`job:${job}`)];
      // repo: the repository the ticket belongs to, as the `repo:` label toTicket reads back (a gate has none).
      if (repo && kind !== 'gate') labelIds = [...(labelIds ?? []), await label(`repo:${repo}`)];
      // Only the owner parks (2026-12-13): every ticket is filed in To Do, so it starts; a team with no such state refuses.
      const startId = await stateId(map.out.ready ?? 'Todo', team);
      if (!startId) throw Object.assign(new Error(`linear: team ${team} has no To Do state to file ${title} in`), { kind: 'fatal' });
      const input = { teamId, title, stateId: startId, ...(labelIds ? { labelIds } : {}), ...(body ? { description: body } : {}), ...(parent ? { parentId: await uuid(parent) } : {}) };
      const id = idOf(key);
      const made = await once(`mutation($input:IssueCreateInput!){issueCreate(input:$input){issue{id identifier}}}`, { input: { ...input, id } }, 'issue', id);
      const issueId = made?.issueCreate.issue.id ?? id;
      // roles: the role record is a link on the issue (src/roles.mjs); the engine writes it for a ticket filed with roles (owner-review: his look).
      if (roles.length && kind !== 'gate') {
        const aid = idOf(`${key}:role`);
        await once(`mutation($input:AttachmentCreateInput!){attachmentCreate(input:$input){success}}`, { input: { id: aid, issueId, title: `Role: ${roles.join(', ')}`, url: `${ROLE_HOST}1/${String(key).replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 80)}?roles=${encodeURIComponent(roles.join(','))}&at=${Date.now()}` } }, 'attachment', aid);
      }
      for (const b of blockers) {
        const rel = idOf(`${key}:blocks:${b}`);
        await once(`mutation($id:String!,$a:String!,$b:String!){issueRelationCreate(input:{id:$id,issueId:$a,relatedIssueId:$b,type:blocks}){success}}`, { id: rel, a: await uuid(b), b: issueId }, 'issueRelation', rel);
      }
      const { issue } = await gql(`query($id:String!){issue(id:$id){${FIELDS}}}`, { id: made?.issueCreate.issue.identifier ?? id });
      return { ...api.toTicket(issue), ...(job ? { job } : {}), ...(kind === 'gate' ? { kind, job: null } : {}) };
    },
    // Put a block: a "blocks" relation from blocker to blocked (a repeat changes nothing).
    async block(blocker, blocked) {
      const { issue } = await gql(`query($id:String!){issue(id:$id){relations{nodes{type relatedIssue{identifier}}}}}`, { id: blocker });
      if ((issue?.relations?.nodes ?? []).some(r => r.type === 'blocks' && r.relatedIssue?.identifier === blocked)) return;
      await gql(`mutation($a:String!,$b:String!){issueRelationCreate(input:{issueId:$a,relatedIssueId:$b,type:blocks}){success}}`, { a: (await gql(`query($id:String!){issue(id:$id){id}}`, { id: blocker })).issue.id, b: (await gql(`query($id:String!){issue(id:$id){id}}`, { id: blocked })).issue.id });
    },
    async unblock(blocker, blocked) {
      const { issue } = await gql(`query($id:String!){issue(id:$id){relations{nodes{id type relatedIssue{identifier}}}}}`, { id: blocker });
      for (const r of issue?.relations?.nodes ?? [])
        if (r.type === 'blocks' && r.relatedIssue?.identifier === blocked) await gql(`mutation($id:String!){issueRelationDelete(id:$id){success}}`, { id: r.id });
    },
    // The issue's description replaced (a reused outcome gains new Done-when lines), or its title (a line's key put in it).
    async updateBody(issueId, body) { await gql(`mutation($i:String!,$d:String!){issueUpdate(id:$i,input:{description:$d}){success}}`, { i: issueId, d: body }); },
    async setTitle(issueId, title) { await gql(`mutation($i:String!,$t:String!){issueUpdate(id:$i,input:{title:$t}){success}}`, { i: issueId, t: title }); },
    async deadline(issueId, at) { const iso = t => (at == null ? null : new Date(t).toISOString()); await gql(`mutation($i:String!,$b:DateTime,$s:DateTime){issueUpdate(id:$i,input:{slaBreachesAt:$b,slaStartedAt:$s}){success}}`, { i: issueId, b: iso(at), s: iso(now()) }); }, // the SLA Linear marks breached by itself
    async tick(issueId, line, text) {
      const { issue } = await gql(`query($id:String!){issue(id:$id){description}}`, { id: issueId });
      const body = tickLine(issue?.description, line, text);
      if (body !== null) await gql(`mutation($i:String!,$d:String!){issueUpdate(id:$i,input:{description:$d}){success}}`, { i: issueId, d: body });
    },
    async attach(issueId, { name, type, data }) { // a file from the app (src/attachments.mjs): Linear's upload address, the bytes, then a link on the issue
      const u = (await gql(`mutation($t:String!,$n:String!,$s:Int!){fileUpload(contentType:$t,filename:$n,size:$s){uploadFile{uploadUrl assetUrl headers{key value}}}}`, { t: type, n: name, s: data.length }))?.fileUpload?.uploadFile;
      await putFile(fetchImpl, u?.uploadUrl, { type, data, headers: u?.headers });
      await gql(`mutation($i:String!,$t:String!,$u:String!){attachmentCreate(input:{issueId:$i,title:$t,url:$u}){success}}`, { i: issueId, t: name, u: u.assetUrl }); return u.assetUrl; },
    async comment(issueId, body, key) {
      const text = body.startsWith(MARKER) ? body : `${MARKER} ${body}`;
      const id = idOf(key);
      try { return await gql(`mutation($id:String!,$i:String!,$b:String!){commentCreate(input:{id:$id,issueId:$i,body:$b}){success}}`, { id, i: issueId, b: text }); }
      catch (e) {
        if ((await gql(`query($id:String!){comment(id:$id){id}}`, { id }).catch(() => null))?.comment)
          return gql(`mutation($id:String!,$b:String!){commentUpdate(id:$id,input:{body:$b}){success}}`, { id, b: text });
        throw e;
      }
    },
    // The roles of a ticket, read now from its role-record links (src/roles.mjs). A read that fails throws: the caller never
    // takes a ticket that was not read for one with no role. A ticket filed by hand whose text asks the owner has owner-review too (withAsked).
    async roles(issueId) {
      const { issue } = await gql(`query($id:String!){issue(id:$id){title description attachments(first:100){nodes{url createdAt}}}}`, { id: issueId });
      if (!issue) throw new Error(`linear: no issue ${issueId}`);
      return withAsked(rolesOf(issue.attachments?.nodes), { title: issue.title, body: issue.description });
    },
    // The ticket's repository as its repo:<name> label (src/unstick.mjs: a repository the engine took for it). The label is made
    // when missing; another repo: label on the ticket goes, so toTicket reads one repository back.
    async setRepo(issueId, repo) {
      const { issue } = await gql(`query($id:String!){issue(id:$id){id team{id} labels{nodes{id name}}}}`, { id: issueId });
      if (!issue) throw new Error(`linear: no issue ${issueId}`);
      const want = await labelId(issue.team.id, `repo:${repo}`);
      const kept = (issue.labels?.nodes ?? []).filter(l => !String(l.name).toLowerCase().startsWith('repo:')).map(l => l.id);
      await gql(`mutation($i:String!,$l:[String!]!){issueUpdate(id:$i,input:{labelIds:$l}){success}}`, { i: issue.id, l: [...kept, want] });
    },
    async moveTo(issueId, stateName) {
      const s = await stateId(stateName, teamOfId(issueId));
      if (!s) return false;
      await gql(`mutation($i:String!,$s:String!){issueUpdate(id:$i,input:{stateId:$s}){success}}`, { i: issueId, s });
      return true;
    },
    // One issue read now, as a pull reads it: a status write reads its ticket before and after (core.mjs). Null when there is none.
    async read(id) { const i = (await gql(`query($id:String!){issue(id:$id){${FIELDS} attachments(first:50){nodes{url createdAt}}}}`, { id }))?.issue; lastState.set(id, i?.state ?? null); return i ? api.toTicket(i) : null; },
    // The stop comment goes through `this`, so a wrapper on comment (the outbound screen) sees it.
    push(db) {
      return pushStages({ db, name: 'linear', out: map.out, intentOut: DEFAULT_STATES.out, pushFrom, scopeOf: teamOfId, moveTo: api.moveTo, read: api.read, comment: (...a) => this.comment(...a), fits: async (id, st) => fitsOf(await statesOf(teamOfId(id)), st, alike),
        statusOf: async id => (await gql(`query($id:String!){issue(id:$id){state{name}}}`, { id })).issue?.state?.name, inBacklog: async id => { if (!lastState.has(id)) await api.read(id); return isBacklog(lastState.get(id)); } });
    },
  };
  return api;
}
