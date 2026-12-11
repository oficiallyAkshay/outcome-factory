// The Linear tracker adapter: Linear holds what a ticket is, the engine holds what it does. It writes back only
// comments (each one marked, so a pull never reads them as notes) and, if configured, state moves.
// The interface every tracker adapter follows is in README.md next to this file.
import { createHash } from 'node:crypto';
import { intentOf as intentOfState, tickLine } from '../../src/stage.mjs';
import { PUSH_TRIES } from '../../src/policy.mjs';
import { rolesOf, withAsked, ROLE_HOST } from '../../src/roles.mjs';
import { signOf } from '../../src/router.mjs';

const API = 'https://api.linear.app/graphql';
export const MARKER = '[outcome-factory]';

// Inbound: a Linear state (by name, then by type) maps to the ticket's intent; a state not listed is held (known, never built).
// The engine derives the stage from the intent and its runs, so "In Progress" never makes a ticket running; a state mapped to
// 'ready' starts a stopped ticket again. Outbound: each stage the map names moves the issue; null writes nothing.
// A stopped ticket goes to Canceled, so moving it back to an open state restarts it. A 'duplicate' type is never work.
const DEFAULT_STATES = { in: { unstarted: 'open', started: 'open', completed: 'done', canceled: 'stopped', duplicate: 'stopped' },
  out: { ready: 'Todo', running: 'In Progress', done: 'Done', stopped: 'Canceled' } };
// A stable id (UUID v4 shape) from a write's key, so a retried write is the same comment, issue or link.
const idOf = key => { const h = createHash('sha256').update(key).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) & 3]}${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const intentOf = v => (v === 'new' ? 'held' : intentOfState(v));
// A stop sign is the Backlog state (by type or name); Triage and every other unmapped state hold a ticket but are no sign.
const isBacklog = s => s?.type === 'backlog' || /^backlog$/i.test(s?.name ?? '');

export function linear({
  apiKey = process.env.LINEAR_API_KEY, team, fetchImpl = fetch,
  jobLabels = {}, defaultJob = 'build', parentJob = 'review', // parentJob: the job a parent ticket runs (the outcome review), so every outcome is reviewable
  outcomeFrom = 'project', // 'project' | 'parent' | 'team': where a ticket's outcome comes from; a conductor (parent) is one goal
  states = {}, pushFrom = 'now', repos = null, // repos: the known repo names; a ticket outside them is not work here
  teamRepos = {}, // by team key: the repository a ticket with no repo: label lands in
  skipTitles = [], // title patterns never built
  gateTitles = [], gateLabels = [],
  commenters = [], // account ids besides the API key's own whose comments may answer a question or instruct a run
  outcomes = null, // outcomes: the outcome ids this install works; set, only those and their child tickets are read
  minRemaining = 5, now = () => Date.now(),
} = {}) {
  const teams = [team].flat().filter(Boolean);
  function teamOfId(id) { const k = String(id ?? '').split('-')[0]; return teams.includes(k) ? k : teams[0]; }
  const skips = skipTitles.map(x => new RegExp(x));
  const gateRes = gateTitles.map(x => new RegExp(x));
  const gated = gateRes.length > 0 || gateLabels.length > 0;
  const isGate = i => gateRes.some(r => r.test(i.title ?? '')) || (i.labels?.nodes ?? []).some(l => gateLabels.includes(l.name));
  const outcomeFor = i => (outcomeFrom === 'parent' ? i.parent?.identifier ?? i.identifier : outcomeFrom === 'team' ? teamOfId(i.identifier) : i.project?.name ?? null); // no project: no outcome, a standalone ticket (never the team key)
  const map = { in: { ...DEFAULT_STATES.in, ...states.in }, out: { ...DEFAULT_STATES.out, ...states.out } };
  // Backlog is parked, not stopped: nobody started the ticket, so no config may map it to a stop (a stopped ticket reads as
  // failed or cancelled and can be refiled). A mapping to an open or ready intent stays; a stop or cancel becomes held.
  for (const k of Object.keys(map.in)) if (/^backlog$/i.test(k) && ['stopped', 'cancelled'].includes(map.in[k])) map.in[k] = 'held';
  const limit = { remaining: null, reset: null, retryAt: null };
  function readLimit(headers) {
    const rem = headers.get('x-ratelimit-requests-remaining');
    const reset = headers.get('x-ratelimit-requests-reset');
    if (rem !== null) limit.remaining = Number(rem);
    if (reset !== null) limit.reset = Number(reset);
  }
  // A rate limit never sleeps the caller (the loop or a job): the call fails at once with the retry time, kept here,
  // and every call before that time fails the same way without going out. The next tick tries again.
  const limited = () => Object.assign(new Error(`linear: rate limit, retry at ${new Date(limit.retryAt).toISOString()}`), { retryAt: limit.retryAt });

  async function gql(query, variables) {
    if (limit.retryAt > now()) throw limited();
    if (limit.remaining !== null && limit.remaining < minRemaining && limit.reset > now()) { limit.retryAt = limit.reset; throw limited(); }
    const r = await fetchImpl(API, { method: 'POST', headers: { 'content-type': 'application/json', authorization: apiKey }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30_000) }); // a half-open connection must not stall the loop
    if (r.headers?.get) readLimit(r.headers);
    const j = await r.json().catch(() => ({}));
    if (r.status === 429 || j.errors?.some(e => e.extensions?.code === 'RATELIMITED')) {
      limit.remaining = 0;
      limit.retryAt = limit.reset > now() ? limit.reset : now() + 60_000;
      throw limited();
    }
    if (j.errors) throw new Error(`linear: ${j.errors.map(e => e.message).join('; ')}`);
    if (r.ok === false) throw new Error(`linear: HTTP ${r.status}`);
    return j.data;
  }

  // A write with a stable id: when it fails because an earlier try already made it (its answer was lost), the
  // lookup finds it and the write counts as done; any other failure stands.
  async function once(mutation, variables, lookup, id) {
    try { return await gql(mutation, variables); }
    catch (e) {
      const had = (await gql(`query($id:String!){${lookup}(id:$id){id}}`, { id }).catch(() => null))?.[lookup];
      if (had) return null;
      throw e;
    }
  }

  // With a cursor the pull asks only for issues updated at or after it (the overlap is harmless:
  // event keys carry updatedAt, so a repeat is ignored). Canceled issues come too, to map their stage.
  const FIELDS = `id identifier title description sortOrder priority updatedAt archivedAt state{name type} parent{identifier} project{name}
    labels{nodes{name}} children(first:1){nodes{id}} inverseRelations{nodes{type issue{identifier}}}`;
  const ISSUES = `query($filter:IssueFilter,$after:String){issues(first:100,after:$after,orderBy:updatedAt,filter:$filter,includeArchived:true){
    pageInfo{hasNextPage endCursor} nodes{${FIELDS} comments(last:20){nodes{id body createdAt user{id}}}
    attachments(first:50){nodes{url createdAt}}}}}`; // the role-record links (src/roles.mjs) come with each issue the pull reads, and the pull reads only issues that changed

  function pickJob(i) {
    const names = i.labels?.nodes?.map(l => l.name) ?? [];
    for (const n of names) if (Object.hasOwn(jobLabels, n)) return jobLabels[n];
    const tagged = names.find(n => n.startsWith('job:'));
    return tagged ? tagged.slice(4) : defaultJob;
  }
  const stageFor = s => map.in[s?.name] ?? map.in[s?.type];

  const scope = new Map();
  let reread = false; // a newly listed outcome: the next pull reads the team whole, for its tickets did not change
  const sought = new Set(); // listed outcomes the engine did not hold, each asked for with one whole read
  // A ticket the engine already holds is in scope, and so is a ticket under one: an outcome the engine files (and its whole tree) is
  // its own work, whether or not the config lists it in `outcomes`.
  const known = (db, id) => !!(id && db?.ticket?.(id));
  async function inScope(id, parentId, db) {
    if (outcomes.includes(id) || known(db, id)) return true;
    return parentId ? ancestorIn(parentId, db) : false;
  }
  async function ancestorIn(id, db) {
    if (known(db, id)) return true; // never cached: a ticket the engine holds now may not be held later
    if (!scope.has(id)) {
      if (outcomes.includes(id)) scope.set(id, true);
      else {
        const up = (await gql(`query($id:String!){issue(id:$id){parent{identifier}}}`, { id })).issue?.parent?.identifier;
        scope.set(id, up ? await ancestorIn(up, db) : false);
      }
    }
    return scope.get(id);
  }

  let self; // the id of the account that owns the API key
  const teamStates = {}, teamIds = {};
  const TYPE_OF = { Backlog: 'backlog', Todo: 'unstarted', 'In Progress': 'started', Done: 'completed', Canceled: 'canceled' };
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
  async function stateId(name, key = teams[0]) {
    teamStates[key] ??= (await gql(`query($team:String!){workflowStates(filter:{team:{key:{eq:$team}}}){nodes{id name type}}}`, { team: key })).workflowStates.nodes;
    return (teamStates[key].find(s => s.name === name) ?? teamStates[key].find(s => s.type === TYPE_OF[name]))?.id;
  }

  const api = {
    // The outcomes the workstreams list (the config reloads live): they are in scope at once, with no restart.
    include(ids) {
      if (!outcomes) return;
      const add = ids.filter(id => !outcomes.includes(id));
      if (!add.length) return;
      outcomes = [...outcomes, ...add]; scope.clear(); reread = true;
    },
    name: 'linear', parentJob, defaultJob,
    toTicket(i) {
      const blockers = i.inverseRelations.nodes.filter(r => r.type === 'blocks').map(r => r.issue.identifier);
      const gone = !!(i.archivedAt || i.removed);
      const stage = gone ? 'stopped' : stageFor(i.state);
      const repoLabels = (i.labels?.nodes ?? []).map(l => l.name).filter(n => n.startsWith('repo:')).map(n => n.slice(5));
      const refused = repoLabels.length > 1 ? `two repo labels: ${repoLabels.join(', ')}` : null;
      const repo = refused ? undefined : repoLabels[0] ?? teamRepos[teamOfId(i.identifier)];
      const gate = !i.children?.nodes?.length && !!i.parent && isGate(i);
      // An outcome head the board wrote as "Parent: ..." with Done-when lines and no child yet has no ticket to build: it runs the outcome review at once,
      // which files its tickets (not only after children finish). A title pattern that skips such tickets does not skip it.
      const bareHead = !i.children?.nodes?.length && !gate && /^\s*parent:/i.test(i.title ?? '') && /^\s*(#+\s*)?done when\b/im.test(i.description ?? '');
      const job = i.children?.nodes?.length || bareHead ? parentJob /* a parent is an outcome: it is reviewed, never built */ : gate || refused || skips.some(r => r.test(i.title ?? '')) || (repos && repo && !repos.includes(repo)) ? null /* a missing repo is not an unknown one: src/unstick.mjs finds it or asks */ : pickJob(i);
      return { id: i.identifier, title: i.title, ...(i.updatedAt ? { seen: i.updatedAt } : {}), team: String(i.identifier).split('-')[0], ...(repo ? { repo } : {}), ...(i.description != null ? { body: String(i.description).slice(0, 100_000) } : {}) /* the schema's cap; real descriptions run past it */, parent: i.parent?.identifier ?? null, blockers, labels: (i.labels?.nodes ?? []).map(l => l.name), ...(i.attachments ? { roles: rolesOf(i.attachments.nodes) } : {}) /* a read with no links (a webhook) leaves the stored roles */, rank: -i.sortOrder, priority: i.priority ?? 0,
        outcome: outcomeFor(i), job, signed: job === parentJob && !gone && isBacklog(i.state), // a sign is on an outcome only
        ...(gated ? { kind: gate ? 'gate' : 'work' } : {}), intent: i.state?.type === 'canceled' ? 'cancelled' /* Canceled and Duplicate: closed for good, whatever the config maps them to */ : stage ? intentOf(stage) : 'held', ...(stage === 'ready' ? { stage } : {}), ...(refused ? { refused } : {}) };
    },
    // The read position lives in the work database, beside the push cursor, so a restored or recreated database
    // never trusts a file left beside it. With no database (or no position yet) the pull is a full pull.
    async pull(db) {
      const events = [];
      // The tickets held before the stop sign was read have no mark: the first pull that reads it is a full pull (the event key names it, so a
      // ticket that has not changed is not skipped as a repeat), and the flag below says it ran. It reads the role links again too.
      const rolesRead = !db || db.kv('linear:signs-read') !== null;
      const missing = (db && outcomes ? outcomes : []).filter(id => !sought.has(id) && !known(db, id));
      const whole = reread || missing.length > 0;
      const since = rolesRead && !whole ? db?.kv('linear:since') ?? null : null;
      let after = null, newest = since;
      do {
        const filter = { team: { key: teams.length > 1 ? { in: teams } : { eq: teams[0] } }, ...(since ? { updatedAt: { gte: since } } : {}) };
        const { issues } = await gql(ISSUES, { filter, after });
        for (const i of issues.nodes) {
          // A full read leaves out a cancelled or archived issue the engine never held; one it holds is read, so it closes here too.
          if (!since && (i.archivedAt || ['canceled', 'duplicate'].includes(i.state?.type)) && !known(db, i.identifier)) continue;
          // A scoped install keeps only its own outcomes and their tickets: other goals on the team are not its work.
          // An Urgent issue (priority 1) needs no outcome: it always comes in.
          if (outcomes && i.priority !== 1 && !(await inScope(i.identifier, i.parent?.identifier, db))) continue;
          events.push({ key: `linear:${i.identifier}:${i.updatedAt}:signs`, source: 'linear', type: 'ticket.upsert', ticket: i.identifier, payload: api.toTicket(i) });
          for (const c of i.comments.nodes) {
            if (c.body?.startsWith(MARKER)) continue; // the engine's own comment, never a note
            if (!since || c.createdAt < since) continue;
            events.push({ key: `linear:comment:${c.id}`, source: 'linear', type: 'note', ticket: i.identifier, payload: { text: c.body, author: c.user?.id ?? null } });
          }
          if (!newest || i.updatedAt > newest) newest = i.updatedAt;
        }
        after = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
      } while (after);
      // The read position moves only once the caller has stored these events (commit), so a crash between the read
      // and the store reads them again; their keys make a repeat harmless.
      events.commit = () => {
        if (db && newest && newest !== db.kv('linear:since')) db.kv('linear:since', newest);
        if (db && !rolesRead) db.kv('linear:signs-read', 1);
        if (whole) { reread = false; for (const id of missing) sought.add(id); }
      };
      return events;
    },
    // The accounts whose comments may answer a question or instruct a run: the one that owns the API key, and the
    // configured commenters. Any other comment is kept as a note (src/intake.mjs). The key's account is read once.
    async owners() {
      self ??= (await gql('query{viewer{id}}').catch(() => null))?.viewer?.id;
      return new Set([self, ...commenters].filter(Boolean));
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
          const { blockers, parent: _, ...t } = api.toTicket(issue);
          // A removal keeps its own key: the last update of the same issue shares its updatedAt.
          return { key: `linear:${d.identifier}:${d.updatedAt}${removed ? ':removed' : ''}`, source: 'linear', type: 'ticket.upsert', ticket: d.identifier, payload: { ...t, ...(parent ? { parent } : {}) } };
        }
        if (body.type === 'Comment' && body.action === 'create') {
          if (d.body?.startsWith(MARKER)) return null; // the engine's own comment, never a note
          const ticket = d.issue?.identifier ?? (d.issueId ? db.kv(`linear-id:${d.issueId}`) : null);
          return { key: `linear:comment:${d.id}`, source: 'linear', type: 'note', ticket, payload: { text: d.body, author: d.userId ?? d.user?.id ?? null } };
        }
        return null;
      },
    },
    async webhook(url, secret) {
      for (const key of teams) {
        const teamId = await teamIdOf(key);
        await gql(`mutation($input:WebhookCreateInput!){webhookCreate(input:$input){success}}`, { input: { url, secret, teamId, resourceTypes: ['Issue', 'Comment'] } });
      }
    },
    async create({ title, body, parent, teamFrom = null, blockers = [], job = null, kind = 'work', key, backlog = false, start = false, repo = null, roles = [] }) {
      const uuid = async ident => (await gql(`query($id:String!){issue(id:$id){id}}`, { id: ident })).issue.id;
      const team = teamOfId(parent ?? teamFrom);
      const teamId = await teamIdOf(team);
      const label = name => labelId(teamId, name);
      let labelIds;
      if (kind === 'gate') { if (gateLabels.length) labelIds = [await label(gateLabels[0])]; job = null; }
      else if (job && job !== defaultJob) labelIds = [await label(`job:${job}`)];
      // repo: the repository the ticket belongs to, as the `repo:` label toTicket reads back (a gate has none).
      if (repo && kind !== 'gate') labelIds = [...(labelIds ?? []), await label(`repo:${repo}`)];
      // backlog: filed in the Backlog state, not started. A team with no such state refuses: a ticket in the default state would start.
      const backlogId = backlog ? await stateId('Backlog', team) : null;
      if (backlog && !backlogId) throw Object.assign(new Error(`linear: team ${team} has no Backlog state to file ${title} in`), { kind: 'fatal' });
      // start: approved work (the owner's pick), filed in To Do so it starts; a team with no such state refuses.
      const startId = start && !backlog ? await stateId('Todo', team) : null;
      if (start && !backlog && !startId) throw Object.assign(new Error(`linear: team ${team} has no To Do state to file ${title} in`), { kind: 'fatal' });
      const input = { teamId, title, ...(backlogId || startId ? { stateId: backlogId ?? startId } : {}), ...(labelIds ? { labelIds } : {}), ...(body ? { description: body } : {}), ...(parent ? { parentId: await uuid(parent) } : {}) };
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
    // The issue's description replaced (a reused outcome gains new Done-when lines).
    async updateBody(issueId, body) {
      await gql(`mutation($i:String!,$d:String!){issueUpdate(id:$i,input:{description:$d}){success}}`, { i: issueId, d: body });
    },
    async tick(issueId, line, text) {
      const { issue } = await gql(`query($id:String!){issue(id:$id){description}}`, { id: issueId });
      const body = tickLine(issue?.description, line, text);
      if (body !== null) await gql(`mutation($i:String!,$d:String!){issueUpdate(id:$i,input:{description:$d}){success}}`, { i: issueId, d: body });
    },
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
    async push(db) {
      const stored = db.kv('linear:pushed') ?? undefined;
      const pushed = stored !== undefined ? Number(stored) : (pushFrom === 'start' ? 0 : db.entrySeq());
      const keep = n => db.kv('linear:pushed', n);
      if (stored === undefined) keep(pushed);
      const move = async (id, name) => {
        if (!await api.moveTo(id, name)) db.addEntry({ ticket: id, kind: 'finding', key: `nostate:${teamOfId(id)}:${name}`, body: { error: `linear: team ${teamOfId(id)} has no workflow state "${name}": map it in states.out` } });
      };
      const owe = id => { if (db.kv(`linear:owed:${id}`) === null) db.kv(`linear:owed:${id}`, 1); };
      // Behind a stop sign no status changes: before each status write the issue's state is read, and a write over Backlog or over a
      // ticket a sign holds is skipped and owed (the level check below sets it once the sign is off). Done after a merge still lands.
      const stateOf = async id => (await gql(`query($id:String!){issue(id:$id){state{name type}}}`, { id }))?.issue?.state;
      const signed = id => { const t = db.ticket(id); return !!t && !!signOf(t, x => db.ticket(x), x => db.children(x)); };
      const held = (id, name, state) => name !== map.out.done && (signed(id) || isBacklog(state));
      const list = db.entriesAfter(pushed, { kind: 'stage', source: 'linear' });
      for (const e of list) {
        const body = e.body;
        try {
        // The state move says it; only a stop, which no state shows, gets a comment with its reason: one alert per
        // ticket and stop kind, so a repeat stop of the same kind updates it.
        if (body.stage === 'stopped') {
          const { error: why, kind = 'fatal', class: cls } = db.entries(e.ticket, 'finding').at(-1)?.body ?? {};
          await this.comment(e.ticket, `The engine stopped work on this ticket (${kind}${cls ? `, ${cls}` : ''})${why ? `: ${String(why).slice(0, 500)}` : '.'}`, `stop:${e.ticket}:${kind}`);
        }
        const want = map.out[body.stage];
        if (want && held(e.ticket, want, want === map.out.done || signed(e.ticket) ? null : await stateOf(e.ticket))) owe(e.ticket);
        else if (want) await move(e.ticket, want);
        } catch (err) {
          // An entry that keeps failing (a state the team lacks, a deleted issue) must not block every later one:
          // each try is counted on an alarm row, so a restart keeps the count; after a few it is skipped and recorded on its ticket.
          if (db.alarm({ key: `pf:${e.seq}` }) < PUSH_TRIES) throw err;
          db.addEntry({ ticket: e.ticket, kind: 'finding', key: `push:${e.seq}`, body: { error: `linear: could not write ${e.kind} back: ${err.message ?? err}` } });
          owe(e.ticket); // the entry leaves the log, but the ticket is owed a level check against its derived stage
        }
        keep(e.seq); // saved per entry, so a failure part way resends nothing already sent
      }
      // Level check: a ticket whose entry was given up is compared with Linear as it is now. The desired state is the
      // derived stage (its latest stage entry) mapped through map.out; the ticket moves only when the two differ.
      for (const name of db.kvKeys('linear:owed:')) {
        const id = name.slice('linear:owed:'.length);
        try {
          const stage = db.entries(id, 'stage').at(-1)?.body?.stage;
          const want = stage && map.out[stage];
          if (want) {
            if (want !== map.out.done && signed(id)) continue; // still owed: the sign is on
            const seen = await stateOf(id);
            if (held(id, want, seen)) continue;
            if (seen?.name !== want) await move(id, want);
          }
          db.kvDelete(name);
        } catch { /* still owed: the next push checks again */ }
      }
      return list.length;
    },
  };
  return api;
}
