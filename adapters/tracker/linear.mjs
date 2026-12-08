// The Linear tracker adapter: Linear holds what a ticket is (title, text, parent, blockers, order);
// the engine holds what it does. It turns issues and comments into events, and writes back only
// comments (each one marked, so a pull never reads them as notes) and, if configured, state moves.
// The interface every tracker adapter follows is in README.md next to this file.
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { intentOf as intentOfState } from '../../src/stage.mjs';
import { tickLine } from '../../src/outcomes.mjs';

const API = 'https://api.linear.app/graphql';
export const MARKER = '[outcome-factory]';
const PUSH_TRIES = 3;

// Inbound: a Linear state (by name first, then by type) maps to the ticket's intent: open, closed or cancelled (or
// a stage name that stands for one: done is closed, stopped is cancelled, ready, running and waiting are open).
// A state not listed is held: the ticket is known but never built. The engine derives the stage from the intent
// and its runs, so "In Progress" never makes a ticket running. A state mapped to 'ready' also starts a stopped
// ticket again. Outbound: each engine stage the map names moves the issue to that Linear state (by default the states
// every Linear team has; 'waiting' needs a state such as "In Review" set in the config). A stage mapped to null is not
// written. A stopped ticket goes to Canceled, so moving it back to an open state restarts it.
// Linear also has a 'duplicate' state type: a duplicate is never work.
const DEFAULT_STATES = { in: { unstarted: 'open', started: 'open', completed: 'done', canceled: 'stopped', duplicate: 'stopped' },
  out: { ready: 'Todo', running: 'In Progress', done: 'Done', stopped: 'Canceled' } };
// A stable id (UUID v4 shape) from a write's key, so a retried write is the same comment, issue or link.
const idOf = key => { const h = createHash('sha256').update(key).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) & 3]}${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const intentOf = v => (v === 'new' ? 'held' : intentOfState(v));

export function linear({
  apiKey = process.env.LINEAR_API_KEY, team, fetchImpl = fetch,
  jobLabels = {}, jobPrefix = 'job:', repoPrefix = 'repo:', defaultJob = 'build', jobFor, outcomeFrom = 'project', parentJob = 'review', // parentJob: the job a parent ticket runs (the outcome review), so every outcome is reviewable // 'project' | 'parent' | 'team': where a ticket's outcome comes from; a conductor (parent) is one goal
  outcomeFor: outcomeOf = null,
  states = {}, cursorFile = null, pushFrom = 'now', repos = null, // repos: the known repo names; a ticket outside them is not work here
  teamRepos = {}, // by team key: the repository a ticket with no repo: label lands in
  skipTitles = [], // title patterns never built
  // A child is a gate (a closing ticket, a round review) when its title matches one of gateTitles (regular expressions)
  // or it carries one of gateLabels. A gate never holds its outcome's review, never runs, and closes with the outcome.
  gateTitles = [], gateLabels = [],
  outcomes = null, // outcomes: the outcome ids this install works; set, only those and their child tickets are read
  minRemaining = 5, now = () => Date.now(),
} = {}) {
  // team: one key, or a list: one install reads every team, and each ticket's team is the prefix of its identifier.
  const teams = [team].flat().filter(Boolean);
  function teamOfId(id) { const k = String(id ?? '').split('-')[0]; return teams.includes(k) ? k : teams[0]; }
  const skips = skipTitles.map(x => new RegExp(x));
  const gateRes = gateTitles.map(x => new RegExp(x));
  const gated = gateRes.length > 0 || gateLabels.length > 0;
  const isGate = i => gateRes.some(r => r.test(i.title ?? '')) || (i.labels?.nodes ?? []).some(l => gateLabels.includes(l.name));
  const outcomeFor = outcomeOf ?? (i => (outcomeFrom === 'parent' ? i.parent?.identifier ?? i.identifier : outcomeFrom === 'team' ? teamOfId(i.identifier) : i.project?.name ?? null)); // no project: no outcome, a standalone ticket (never the team key)
  const map = { in: { ...DEFAULT_STATES.in, ...states.in }, out: { ...DEFAULT_STATES.out, ...states.out } };
  const limit = { remaining: null, reset: null, retryAt: null };
  // Several processes read the cursor (the controller and each job): a save replaces the file whole (write, then
  // rename), and a file that cannot be read counts as no cursor rather than stopping the process.
  const load = () => { try { return JSON.parse(readFileSync(cursorFile, 'utf8')) ?? {}; } catch { return {}; } };
  let cursor = existsSync(cursorFile ?? '') ? load() : {};
  const save = () => {
    if (!cursorFile) return;
    mkdirSync(dirname(cursorFile), { recursive: true });
    const tmp = `${cursorFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(cursor));
    renameSync(tmp, cursorFile);
  };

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
    // The last answer said the budget is nearly spent: defer to its reset.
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
  const FIELDS = `id identifier title description sortOrder priority updatedAt state{name type} parent{identifier} project{name}
    labels{nodes{name}} children(first:1){nodes{id}} inverseRelations{nodes{type issue{identifier}}}`;
  const ISSUES = `query($filter:IssueFilter,$after:String){issues(first:100,after:$after,orderBy:updatedAt,filter:$filter,includeArchived:true){
    pageInfo{hasNextPage endCursor} nodes{id identifier title description sortOrder priority updatedAt archivedAt state{name type} parent{identifier} project{name}
    labels{nodes{name}} children(first:1){nodes{id}} inverseRelations{nodes{type issue{identifier}}} comments(last:20){nodes{id body createdAt}}}}}`;

  function pickJob(i) {
    if (jobFor) return jobFor(i);
    const names = i.labels?.nodes?.map(l => l.name) ?? [];
    for (const n of names) if (jobLabels[n]) return jobLabels[n];
    const tagged = names.find(n => n.startsWith(jobPrefix));
    return tagged ? tagged.slice(jobPrefix.length) : defaultJob;
  }
  const stageFor = s => map.in[s?.name] ?? map.in[s?.type];

  // A ticket is in scope when it or any ancestor is a listed outcome: a child can itself be an outcome (a goal of goals).
  const scope = new Map();
  async function inScope(id, parentId) {
    if (outcomes.includes(id)) return true;
    return parentId ? ancestorIn(parentId) : false;
  }
  async function ancestorIn(id) {
    if (!scope.has(id)) {
      if (outcomes.includes(id)) scope.set(id, true);
      else {
        const up = (await gql(`query($id:String!){issue(id:$id){parent{identifier}}}`, { id })).issue?.parent?.identifier;
        scope.set(id, up ? await ancestorIn(up) : false);
      }
    }
    return scope.get(id);
  }

  const stateIds = {}, teamIds = {};
  async function stateId(name, key = teams[0]) {
    if (!stateIds[key]) {
      const { workflowStates } = await gql(`query($team:String!){workflowStates(filter:{team:{key:{eq:$team}}}){nodes{id name type}}}`, { team: key });
      stateIds[key] = Object.fromEntries(workflowStates.nodes.map(s => [s.name, s.id]));
    }
    return stateIds[key][name];
  }

  const api = {
    name: 'linear',
    marker: MARKER,
    rateLimit: () => ({ ...limit }),
    toTicket(i) {
      const blockers = i.inverseRelations.nodes.filter(r => r.type === 'blocks').map(r => r.issue.identifier);
      // An archived or removed issue is gone for the tracker: its intent is cancelled, whatever its state says.
      const gone = !!(i.archivedAt || i.removed);
      const stage = gone ? 'stopped' : stageFor(i.state);
      // Two repo labels name no one repository: the ticket is refused (never built), and the refusal is a finding.
      const repoLabels = (i.labels?.nodes ?? []).map(l => l.name).filter(n => n.startsWith(repoPrefix)).map(n => n.slice(repoPrefix.length));
      const refused = repoLabels.length > 1 ? `two repo labels: ${repoLabels.join(', ')}` : null;
      const repo = refused ? undefined : repoLabels[0] ?? teamRepos[teamOfId(i.identifier)];
      // The kind is the tracker's to say: with a gate rule set, every child carries it, so a ticket that stops matching is work again.
      const gate = !i.children?.nodes?.length && !!i.parent && isGate(i);
      return { id: i.identifier, title: i.title, ...(i.updatedAt ? { seen: i.updatedAt } : {}), team: String(i.identifier).split('-')[0], ...(repo ? { repo } : {}), ...(i.description != null ? { body: String(i.description).slice(0, 100_000) } : {}) /* the schema's cap; real descriptions run past it */, parent: i.parent?.identifier ?? null, blockers, rank: -i.sortOrder, priority: i.priority ?? 0,
        outcome: outcomeFor(i), job: i.children?.nodes?.length ? parentJob /* a parent is an outcome: it is reviewed, never built */ : gate || refused || skips.some(r => r.test(i.title ?? '')) || (repos && !repos.includes(repo)) ? null : pickJob(i),
        ...(gated ? { kind: gate ? 'gate' : 'work' } : {}), intent: stage ? intentOf(stage) : 'held', ...(stage === 'ready' ? { stage } : {}), ...(refused ? { refused } : {}) };
    },
    // With the work database (the engine passes it) the read position lives there, beside the push cursor, so a
    // restored or recreated database never trusts a file left beside it. Without one, the cursor file is used.
    async pull(db) {
      const events = [];
      const since = db ? db.kv('linear:since') : cursor.since ?? null;
      let after = null, newest = since;
      do {
        const filter = { team: { key: teams.length > 1 ? { in: teams } : { eq: teams[0] } }, ...(since ? { updatedAt: { gte: since } } : {}) };
        const { issues } = await gql(ISSUES, { filter, after });
        for (const i of issues.nodes) {
          // On the first full pull, a canceled issue is not news: skip it unless the engine already knows it.
          if (!since && (i.archivedAt || ['canceled', 'duplicate'].includes(i.state?.type))) continue;
          // A scoped install keeps only its own outcomes and their tickets: other goals on the team are not its work.
          // An Urgent issue (priority 1) needs no outcome: it always comes in.
          if (outcomes && i.priority !== 1 && !(await inScope(i.identifier, i.parent?.identifier))) continue;
          events.push({ key: `linear:${i.identifier}:${i.updatedAt}`, source: 'linear', type: 'ticket.upsert', ticket: i.identifier, payload: api.toTicket(i) });
          for (const c of i.comments.nodes) {
            if (c.body?.includes(MARKER)) continue; // the engine's own comment, never a note
            // Comments written before the first pull are history, not notes: a real board has thousands.
            if (!since || c.createdAt < since) continue;
            events.push({ key: `linear:comment:${c.id}`, source: 'linear', type: 'note', ticket: i.identifier, payload: { text: c.body } });
          }
          if (!newest || i.updatedAt > newest) newest = i.updatedAt;
        }
        after = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
      } while (after);
      // The read position moves only once the caller has stored these events (commit), so a crash between the read
      // and the store reads them again; their keys make a repeat harmless.
      events.commit = () => {
        if (db) { if (newest && newest !== db.kv('linear:since')) db.kv('linear:since', newest); }
        else if (newest !== cursor.since) { cursor.since = newest; save(); }
      };
      return events;
    },
    // A webhook on each team for issues and comments, signed with secret (webhooks register).
    async webhook(url, secret) {
      for (const key of teams) {
        const teamId = teamIds[key] ??= (await gql(`query($k:String!){teams(filter:{key:{eq:$k}}){nodes{id}}}`, { k: key })).teams.nodes[0]?.id;
        if (!teamId) throw new Error(`linear: no team ${key}`);
        await gql(`mutation($input:WebhookCreateInput!){webhookCreate(input:$input){success}}`, { input: { url, secret, teamId, resourceTypes: ['Issue', 'Comment'] } });
      }
    },
    // Make an issue under a parent, with its blockers; returns it as a ticket. The outcome review calls it.
    // key: a stable key for the write; a retry with the same key makes no second issue and no second link.
    // kind 'gate': the issue carries the first gate label, so a pull reads it back as a gate.
    async create({ title, body, parent, blockers = [], job = null, kind = 'work', key = null }) {
      const uuid = async ident => (await gql(`query($id:String!){issue(id:$id){id}}`, { id: ident })).issue.id;
      const team = teamOfId(parent);
      const teamId = teamIds[team] ??= (await gql(`query($k:String!){teams(filter:{key:{eq:$k}}){nodes{id}}}`, { k: team })).teams.nodes[0]?.id;
      if (!teamId) throw new Error(`linear: no team ${team}`);
      const label = async name => (await gql(`query($t:ID!,$n:String!){issueLabels(filter:{team:{id:{eq:$t}},name:{eq:$n}}){nodes{id}}}`, { t: teamId, n: name })).issueLabels.nodes[0]?.id
        ?? (await gql(`mutation($input:IssueLabelCreateInput!){issueLabelCreate(input:$input){issueLabel{id}}}`, { input: { teamId, name } })).issueLabelCreate.issueLabel.id;
      // The runbook is a `job:` label (what a pull reads it back from); a default job needs none. A gate has no job.
      let labelIds;
      if (kind === 'gate') { if (gateLabels.length) labelIds = [await label(gateLabels[0])]; job = null; }
      else if (job && job !== defaultJob) labelIds = [await label(`${jobPrefix}${job}`)];
      const input = { teamId, title, ...(labelIds ? { labelIds } : {}), ...(body ? { description: body } : {}), ...(parent ? { parentId: await uuid(parent) } : {}) };
      const id = key ? idOf(key) : undefined;
      const made = key ? await once(`mutation($input:IssueCreateInput!){issueCreate(input:$input){issue{id identifier}}}`, { input: { ...input, id } }, 'issue', id)
        : await gql(`mutation($input:IssueCreateInput!){issueCreate(input:$input){issue{id identifier}}}`, { input });
      const issueId = made?.issueCreate.issue.id ?? id;
      for (const b of blockers) {
        const rel = key ? idOf(`${key}:blocks:${b}`) : undefined;
        const vars = { a: await uuid(b), b: issueId, ...(rel && { id: rel }) };
        if (rel) await once(`mutation($id:String!,$a:String!,$b:String!){issueRelationCreate(input:{id:$id,issueId:$a,relatedIssueId:$b,type:blocks}){success}}`, vars, 'issueRelation', rel);
        else await gql(`mutation($a:String!,$b:String!){issueRelationCreate(input:{issueId:$a,relatedIssueId:$b,type:blocks}){success}}`, vars);
      }
      const { issue } = await gql(`query($id:String!){issue(id:$id){${FIELDS}}}`, { id: made?.issueCreate.issue.identifier ?? id });
      return { ...api.toTicket(issue), ...(job ? { job } : {}), ...(kind === 'gate' ? { kind, job: null } : {}) };
    },
    // Release a block: delete the "blocks" relation from blocker to blocked. A closed outcome calls it.
    async unblock(blocker, blocked) {
      const { issue } = await gql(`query($id:String!){issue(id:$id){relations{nodes{id type relatedIssue{identifier}}}}}`, { id: blocker });
      for (const r of issue?.relations?.nodes ?? [])
        if (r.type === 'blocks' && r.relatedIssue?.identifier === blocked) await gql(`mutation($id:String!){issueRelationDelete(id:$id){success}}`, { id: r.id });
    },
    // Tick a met Done-when line in the issue's description; nothing else in it changes.
    async tick(issueId, line, text) {
      const { issue } = await gql(`query($id:String!){issue(id:$id){description}}`, { id: issueId });
      const body = tickLine(issue?.description, line, text);
      if (body !== null) await gql(`mutation($i:String!,$d:String!){issueUpdate(id:$i,input:{description:$d}){success}}`, { i: issueId, d: body });
    },
    // key: a stable key for the write; a write with the same key is the same comment, updated to the newest text.
    async comment(issueId, body, key = null) {
      const text = body.startsWith(MARKER) ? body : `${MARKER} ${body}`;
      if (!key) return gql(`mutation($i:String!,$b:String!){commentCreate(input:{issueId:$i,body:$b}){success}}`, { i: issueId, b: text });
      const id = idOf(key);
      try { return await gql(`mutation($id:String!,$i:String!,$b:String!){commentCreate(input:{id:$id,issueId:$i,body:$b}){success}}`, { id, i: issueId, b: text }); }
      catch (e) {
        if ((await gql(`query($id:String!){comment(id:$id){id}}`, { id }).catch(() => null))?.comment)
          return gql(`mutation($id:String!,$b:String!){commentUpdate(id:$id,input:{body:$b}){success}}`, { id, b: text });
        throw e;
      }
    },
    async moveTo(issueId, stateName) {
      const s = await stateId(stateName, teamOfId(issueId));
      if (!s) throw new Error(`linear: no workflow state named ${stateName}`);
      return gql(`mutation($i:String!,$s:String!){issueUpdate(id:$i,input:{stateId:$s}){success}}`, { i: issueId, s });
    },
    // Write back what the engine did since the last push: stage changes on Linear tickets. A question is not
    // written here: raising it posts it once, as a comment.
    // Returns how many entries it sent. The first push starts at "now" unless pushFrom is 'start'.
    async push(db) {
      const rows = q => db.raw.prepare(q);
      // The push cursor lives in the work database, beside the entries it indexes. A cursor file from before keeps its value.
      const stored = db.kv('linear:pushed') ?? undefined;
      const pushed = stored !== undefined ? Number(stored) : cursor.pushed ?? (pushFrom === 'start' ? 0 : rows('SELECT COALESCE(MAX(rowid),0) m FROM entries').get().m);
      const keep = n => db.kv('linear:pushed', n);
      if (stored === undefined) keep(pushed);
      const owe = id => { if (db.kv(`linear:owed:${id}`) === null) db.kv(`linear:owed:${id}`, 1); };
      const list = rows(`SELECT e.rowid AS seq, e.key, e.ticket, e.kind, e.body FROM entries e JOIN tickets t ON t.id=e.ticket
        WHERE t.source='linear' AND e.kind='stage' AND e.rowid > ? ORDER BY e.rowid`).all(pushed);
      for (const e of list) {
        const body = JSON.parse(e.body);
        try {
        // The state move says it; only a stop, which no state shows, gets a comment with its reason: one alert per
        // ticket and stop kind, so a repeat stop of the same kind updates it.
        if (map.out[body.stage]) await api.moveTo(e.ticket, map.out[body.stage]);
        if (body.stage === 'stopped') {
          const { error: why, kind = 'fatal', class: cls } = db.entries(e.ticket, 'finding').at(-1)?.body ?? {};
          await api.comment(e.ticket, `The engine stopped work on this ticket (${kind}${cls ? `, ${cls}` : ''})${why ? `: ${String(why).slice(0, 500)}` : '.'}`, `stop:${e.ticket}:${kind}`);
        }
        } catch (err) {
          // An entry that keeps failing (a state the team lacks, a deleted issue) must not block every later one:
          // each try is counted in entries, so a restart keeps the count; after a few it is skipped and recorded on its ticket.
          const tries = rows(`SELECT count(*) n FROM entries WHERE key LIKE ?`).get(`pf:${e.seq}:%`).n + 1;
          if (tries < PUSH_TRIES) {
            db.addEntry({ ticket: e.ticket, kind: 'note', body: { unpushed: e.kind, error: String(err.message ?? err) }, key: `pf:${e.seq}:${tries}` });
            throw err;
          }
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
            const seen = (await gql(`query($id:String!){issue(id:$id){state{name}}}`, { id })).issue?.state?.name;
            if (seen !== want) await api.moveTo(id, want);
          }
          db.kvDelete(name);
        } catch { /* still owed: the next push checks again */ }
      }
      return list.length;
    },
  };
  return api;
}
