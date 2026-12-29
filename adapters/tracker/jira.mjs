// The Jira tracker adapter (alpha): one Jira Cloud project's issues are the tickets, read and written through the REST API v3.
// A status maps by its name, then by its status category (To Do, In Progress, Done); a Done-category status whose name or
// resolution says cancelled, won't do or duplicate is cancelled. Parents are the issue's `parent` (an epic or a parent task);
// blockers are "Blocks" links. Questions, answers and stop reasons are posted as comments; a comment is never read as input.
// The interface is in README.md next to this file; what every tracker does the same way is in core.mjs.
import { tickLine } from '../../src/stage.mjs';
import { withAsked } from '../../src/roles.mjs';
import { writeStatus } from '../../src/status-write.mjs';
import { stableId as idOf, statusMap, statusKey, ticketRules, ticketParts, fileLabels, filed, limitedClient, pullChanged, wholeEvery, pushStages, isBacklog, fitsOf, statusView } from './core.mjs';

export const MARKER = '[outcome-factory]';
const PROP = 'outcome-factory.comments'; // an issue property: comment key -> comment id, so a repeated comment edits its own
const CANCEL = /cancel|won.?t|declin|duplicate|reject|abandon|obsolete/i;
const alike = (status, s) => CANCEL.test(status) && CANCEL.test(s.name); // a cancel goes to a cancel-like status; two of them are an ask
const FIELDS = ['summary', 'description', 'status', 'resolution', 'labels', 'parent', 'issuelinks', 'issuetype', 'subtasks', 'updated', 'created'];

// Jira's default statuses by name, then its three status categories (new, indeterminate, done); `canceled` is the type this
// adapter gives a Done-category status that reads as cancelled.
const DEFAULT_STATES = { in: { Backlog: 'held', Triage: 'held', new: 'open', indeterminate: 'open', done: 'done', canceled: 'stopped' },
  out: { ready: 'To Do', running: 'In Progress', done: 'Done', stopped: 'Canceled' } };

// Jira v3 text is Atlassian Document Format. The engine's text goes in as one paragraph per line, and comes back out the same.
// A person's rich text reads as plain lines: headings as `#`, list items as `- `, task items as `- [ ]` or `- [x]`.
export const toAdf = text => ({ type: 'doc', version: 1, content: String(text).split('\n').map(l => ({ type: 'paragraph', content: l ? [{ type: 'text', text: l }] : [] })) });
const inline = n => (n.type === 'text' ? n.text : n.type === 'hardBreak' ? '\n' : n.attrs?.text ?? (n.content ?? []).map(inline).join(''));
const block = n => n.type === 'heading' ? `${'#'.repeat(n.attrs?.level ?? 1)} ${inline(n)}`
  : n.type === 'bulletList' || n.type === 'orderedList' ? n.content.map(li => `- ${(li.content ?? []).map(block).join(' ')}`).join('\n')
    : n.type === 'taskList' ? n.content.map(t => `- [${t.attrs?.state === 'DONE' ? 'x' : ' '}] ${inline(t)}`).join('\n')
      : n.type === 'codeBlock' ? `\`\`\`\n${inline(n)}\n\`\`\`` : inline(n);
export const adfText = doc => (doc == null ? null : typeof doc === 'string' ? doc : (doc.content ?? []).map(block).join('\n'));

export function jira({
  apiKey = process.env.JIRA_API_KEY, email = process.env.JIRA_EMAIL, site, team, // site: "<name>.atlassian.net"; team: the project key
  fetchImpl = fetch, issueType = 'Task', subtaskType = 'Subtask', linkType = 'Blocks',
  jobLabels = {}, defaultJob = 'build', designJob = null, designSkill = null, parentJob = 'review',
  states = {}, pushFrom = 'now', repos = null, repoInfo = null, teamRepos = {}, // teamRepos[team]: the repository a ticket with no repo: label lands in
  skipTitles = [], gateTitles = [], gateLabels = [], minRemaining = 5, now = () => Date.now(),
} = {}) {
  const rules = ticketRules({ jobLabels, defaultJob, designJob, designSkill, skipTitles, gateTitles, gateLabels });
  const map = statusMap(DEFAULT_STATES, states);
  const base = `${/^https?:\/\//.test(site ?? '') ? site : `https://${site}`}`.replace(/\/+$/, '');
  // A Cloud API token signs in with the account's email (basic); with no email the key is sent as a bearer token.
  const authorization = email ? `Basic ${Buffer.from(`${email}:${apiKey}`).toString('base64')}` : `Bearer ${apiKey}`;
  const call = limitedClient({ name: 'jira', url: `${base}/rest/api/3`, headers: { authorization, accept: 'application/json' }, fetchImpl, now, minRemaining,
    remainingHeader: 'x-ratelimit-remaining', resetHeader: 'x-ratelimit-reset', resetOf: v => Date.parse(v), // Jira sends the reset as an ISO time, on a 429 only
    errorsOf: j => { const m = [...(j.errorMessages ?? []), ...Object.values(j.errors ?? {})]; return m.length ? m : null; } });
  const get = path => call(undefined, { path, method: 'GET' });
  const put = (path, body) => call(body, { path, method: 'PUT' });
  const post = (path, body) => call(body, { path });
  const whole = wholeEvery(15 * 60_000, now); // a change that moves no `updated` is read within 15 minutes and at start
  const lastState = new Map();
  let known = null; // the project's statuses, for the push's asks: read once, and again at each GET /api/statuses
  const projectStatuses = async () => (known = [...new Map((await get(`/project/${encodeURIComponent(team)}/statuses`)).flatMap(t => t.statuses ?? [])
    .map(s => [s.name, { name: s.name, type: s.statusCategory?.key === 'done' && CANCEL.test(s.name) ? 'canceled' : s.statusCategory?.key, team }])).values()]);

  const iso = t => new Date(t).toISOString();
  const links = i => (i.fields.issuelinks ?? []).filter(l => l.type?.name === linkType && l.inwardIssue); // on B, "is blocked by" A: A is the inward issue
  // The status of an issue, in the shape statusMap reads: a name, and a type its defaults map.
  const stateOf = i => {
    const s = i.fields.status, cat = s?.statusCategory?.key;
    return { name: s?.name, type: cat === 'done' && (CANCEL.test(s?.name ?? '') || CANCEL.test(i.fields.resolution?.name ?? '')) ? 'canceled' : cat };
  };
  async function issue(id, extra = '') {
    try { return await get(`/issue/${encodeURIComponent(id)}?fields=${FIELDS.join(',')}${extra}`); }
    catch (e) { if (e.status === 404) return null; throw e; }
  }
  async function must(id, extra) { const i = await issue(id, extra); if (!i) throw new Error(`jira: no issue ${id} in ${team}`); return i; }
  const labelsEdit = (id, add, remove) => put(`/issue/${id}`, { update: { labels: [...remove.map(l => ({ remove: l })), ...add.map(l => ({ add: l }))] } });
  // One label of a kind (repo:, stream:) on an issue: any other label of that kind goes.
  const setOne = async (id, kind, v) => {
    const labels = (await must(id)).fields.labels ?? [], want = `${kind}${v}`;
    const drop = labels.filter(l => l.toLowerCase().startsWith(kind) && l !== want);
    if (drop.length || !labels.includes(want)) await labelsEdit(id, labels.includes(want) ? [] : [want], drop);
  };

  const api = {
    name: 'jira', stage: 'alpha', maintainer: 'Outcome Factory maintainers', pollSeconds: 30, parentJob, defaultJob,
    toTicket(i) {
      const f = i.fields, id = i.key, labels = f.labels ?? [], state = stateOf(i);
      const blocks = links(i), blockers = blocks.map(l => l.inwardIssue.key);
      const closedBlockers = blocks.filter(l => l.inwardIssue.fields?.status?.statusCategory?.key === 'done').map(l => l.inwardIssue.key);
      const parent = f.parent?.key ?? null, kids = (f.issuetype?.hierarchyLevel ?? 0) > 0 || (f.subtasks?.length ?? 0) > 0; // an epic, or a task with sub-tasks
      const body = adfText(f.description);
      const { repo: tRepo, job, head, tail } = ticketParts({ title: f.summary, body, labels, kids, parent, teamRepo: teamRepos[team], state, rules, map, repos, repoInfo, parentJob });
      return { id, title: f.summary, ...(f.updated ? { seen: iso(f.updated) } : {}), ...(Number.isFinite(Date.parse(f.created)) ? { created: Date.parse(f.created) } : {}), team, ...(tRepo ? { repo: tRepo } : {}), ...(body != null ? { body: body.slice(0, 100_000) } : {}),
        parent, blockers, closedBlockers, labels, roles: labels.filter(l => l.startsWith('role:')).map(l => l.slice(5)), rank: -Number(id.split('-').at(-1)), priority: 0,
        outcome: parent ?? id, job, signed: isBacklog(state) && head /* an outcome in Backlog holds its tree */, ...tail };
    },
    async pull(db) {
      const full = whole.due();
      return pullChanged({ db, name: 'jira', full, changedAt: i => iso(i.fields.updated),
        // JQL takes a time only to the minute and in the user's own time zone, so the pull asks by a relative time ("-5m"),
        // one minute wider than the stored position; the overlap is read again and its unchanged tickets write nothing.
        async page(since, after) {
          const back = since ? Math.max(1, Math.ceil((now() - Date.parse(since)) / 60_000) + 1) : null;
          const jql = `project = "${team}"${back ? ` AND updated >= "-${back}m"` : ''} ORDER BY updated ASC`;
          const got = await post('/search/jql', { jql, fields: FIELDS, maxResults: 100, ...(after ? { nextPageToken: after } : {}) });
          return { items: got.issues ?? [], next: got.isLast === false && got.nextPageToken ? got.nextPageToken : null };
        },
        // A whole read leaves out a cancelled issue the engine never held.
        async visit(i, since) {
          if (!since && stateOf(i).type === 'canceled' && !db?.ticket?.(i.key)) return null;
          return [{ source: 'jira', type: 'ticket.upsert', ticket: i.key, payload: api.toTicket(i) }];
        },
        onCommit() { if (full) whole.done(); },
      });
    },
    // create files an issue: a sub-task under a task, or an issue of `issueType` under an epic. It is moved
    // out of a Backlog first status, so it starts as a Linear ticket filed in Todo does.
    async create({ title, body, parent, blockers = [], job = null, kind = 'work', repo: tRepo = null, stream = null, roles = [], key: onceKey = null }) {
      // A retry after a fault past the post finds the issue its first try filed: it carries a label made from the key.
      const once = onceKey ? `of-${idOf(onceKey).slice(0, 18)}` : null;
      const labels = [...fileLabels({ kind, job, repo: tRepo, stream, roles, defaultJob, gateLabels }), ...(once ? [once] : [])];
      const earlier = once ? (await post('/search/jql', { jql: `project = "${team}" AND labels = "${once}"`, fields: ['summary'], maxResults: 1 })).issues?.[0]?.key : null;
      const sub = !earlier && parent && ((await must(parent)).fields.issuetype?.hierarchyLevel ?? 0) === 0;
      const key = earlier ?? (await post('/issue', { fields: { project: { key: team }, issuetype: { name: sub ? subtaskType : issueType }, summary: title,
        ...(body ? { description: toAdf(body) } : {}), ...(labels.length ? { labels } : {}), ...(parent ? { parent: { key: parent } } : {}) } })).key;
      for (const b of blockers) await api.block(b, key);
      if (isBacklog(stateOf(await must(key)))) await writeStatus({ moveTo: api.moveTo, id: key, status: map.out.ready ?? DEFAULT_STATES.out.ready, cause: 'filed' }); // no database at hand: nothing stored
      return filed(api.toTicket(await must(key)), job, kind);
    },
    // Put a block: issue `blocked` is blocked by `blocker` (a repeat changes nothing). The link's inward issue is the one that blocks.
    async block(blocker, blocked) {
      if (links(await must(blocked)).some(l => l.inwardIssue.key === blocker)) return;
      await post('/issueLink', { type: { name: linkType }, inwardIssue: { key: blocker }, outwardIssue: { key: blocked } });
    },
    async unblock(blocker, blocked) {
      const link = links(await must(blocked)).find(l => l.inwardIssue.key === blocker);
      if (link) await call(undefined, { path: `/issueLink/${link.id}`, method: 'DELETE' });
    },
    async updateBody(id, body) { await put(`/issue/${id}`, { fields: { description: toAdf(body) } }); },
    async setTitle(id, title) { await put(`/issue/${id}`, { fields: { summary: title } }); },
    // The issue moved under another parent (src/wait-link.mjs).
    async setParent(id, parent) { await put(`/issue/${id}`, { fields: { parent: { key: parent } } }); },
    async tick(id, line, text) {
      const body = tickLine(adfText((await issue(id))?.fields?.description), line, text);
      if (body !== null) await api.updateBody(id, body);
    },
    // A comment's key is kept in an issue property with its comment id, so a repeat with the same key edits that comment
    // instead of posting again. Only the property is read, and a comment only when an earlier try died after its post.
    async comment(id, body, key) {
      const mark = idOf(key), tag = `[of:${mark.slice(0, 18)}]`;
      const doc = toAdf(body.startsWith(MARKER) ? `${MARKER} ${tag}${body.slice(MARKER.length)}` : `${MARKER} ${tag} ${body}`);
      const seen = (await must(id, `&properties=${PROP}`)).properties?.[PROP] ?? {};
      // The property is first written as pending: a fault after the post leaves it so, and the retry looks for the comment's own tag
      // (and only the tag) before it posts again. A repeat of a finished comment reads no comment.
      if (seen[mark] === 'pending') {
        const found = ((await get(`/issue/${id}/comment?orderBy=-created&maxResults=100`)).comments ?? []).find(c => adfText(c.body)?.includes(tag));
        if (found) seen[mark] = found.id;
      }
      if (seen[mark] && seen[mark] !== 'pending') {
        try { return await put(`/issue/${id}/comment/${seen[mark]}`, { body: doc }); } catch (e) { if (e.status !== 404) throw e; } // deleted: post again
      }
      await put(`/issue/${id}/properties/${PROP}`, { ...seen, [mark]: 'pending' });
      const c = await post(`/issue/${id}/comment`, { body: doc });
      await put(`/issue/${id}/properties/${PROP}`, { ...seen, [mark]: c.id });
    },
    // The roles of a ticket: its `role:` labels. A ticket whose text asks the owner has owner-review too (src/roles.mjs withAsked).
    async roles(id) {
      const i = await must(id);
      return withAsked((i.fields.labels ?? []).filter(l => l.startsWith('role:')).map(l => l.slice(5)), { title: i.fields.summary, body: adfText(i.fields.description) });
    },
    // The ticket's repository as its repo:<name> label; any other repo: label goes.
    async setRepo(id, r) { await setOne(id, 'repo:', r); },
    async setStream(id, s) { await setOne(id, 'stream:', s); },
    // A move takes the issue's workflow transition to a status of that name (a cancel takes any cancel-like status). False when
    // no transition leads there and the issue is not in it already.
    async moveTo(id, status) {
      const want = statusKey(status);
      let ts;
      try { ts = (await get(`/issue/${id}/transitions`)).transitions ?? []; } catch (e) { if (e.status === 404) return false; throw e; }
      const t = ts.find(x => statusKey(x.to?.name) === want) ?? (CANCEL.test(status) ? ts.find(x => CANCEL.test(x.to?.name ?? '')) : null);
      if (!t) return statusKey((await issue(id))?.fields?.status?.name) === want;
      await post(`/issue/${id}/transitions`, { transition: { id: t.id } });
      return true;
    },
    // One issue read now, as a pull reads it: a status write reads its ticket before and after (core.mjs). Null when there is none.
    async read(id) { const i = await issue(id); lastState.set(id, i ? stateOf(i) : null); return i ? api.toTicket(i) : null; },
    // Settings > Statuses: the project's statuses, read now (a Done-category one that reads as cancelled has the type canceled).
    async statuses() { return statusView(map, await projectStatuses(), alike); }, setStates: s => map.set(s),
    push(db) {
      return pushStages({ db, name: 'jira', out: map.out, intentOut: DEFAULT_STATES.out, pushFrom, scopeOf: () => team, moveTo: api.moveTo, read: api.read, comment: (...a) => this.comment(...a),
        fits: async (id, st) => (CANCEL.test(st) ? fitsOf(known ??= await projectStatuses(), st, alike) : []), // only a cancel can fit two
        statusOf: async id => (await issue(id))?.fields?.status?.name ?? null,
        inBacklog: async id => { if (!lastState.has(id)) await api.read(id); return isBacklog(lastState.get(id)); } });
    },
  };
  return api;
}

// The descriptor adapters/tracker/index.mjs lists: how the engine, setup and the fault counts know this tracker.
export const descriptor = { kind: 'jira', connector: 'jira', keyEnv: 'JIRA_API_KEY', make: (config, { scope, designJob }) => jira({ ...scope, ...config, designJob }) };
