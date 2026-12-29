// The GitHub Issues tracker adapter: the repository's issues labeled `for-of` (the readyLabel option) are the tickets. An
// unlabeled issue never enters the board, except a sub-issue of a labeled one (held until it has the label). Removing the
// label parks a ticket the engine holds; a closed one is done or cancelled by its close reason.
// Parents are sub-issues, blockers are issue dependencies ("blocked by"). Questions, answers and stop reasons are posted as
// comments; a comment is never read as input. The interface is in README.md next to this file; what every tracker does the
// same way is in core.mjs.
import { execFileSync } from 'node:child_process';
import { tickLine } from '../../src/stage.mjs';
import { withAsked } from '../../src/roles.mjs';
import { write } from '../../src/github-write.mjs';
import { stableId as idOf, statusMap, statusKey, ticketRules, ticketParts, fileLabels, filed, limitedClient, pullChanged, wholeEvery, pushStages, isBacklog, statusView } from './core.mjs';

const API = 'https://api.github.com/graphql';

// The GitHub CLI's own sign-in, for an install with no GITHUB_TOKEN: `gh auth token` prints the token gh holds.
export function ghToken() {
  try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim(); }
  catch { return ''; }
}
export const MARKER = '[outcome-factory]';
export const READY_LABEL = 'for-of'; // the default readyLabel: doctor checks the repository still has it

// GitHub has two states, open and closed, and a close reason. The adapter names five statuses from them: Ready (open,
// labeled for-of), Open (open, no label: parked like a Backlog, so an outcome there is a stop sign), Closed (completed),
// Not planned and Duplicate. `states.in` and `states.out` in the config map these names like any tracker's.
const DEFAULT_STATES = { in: { ready: 'open', backlog: 'held', completed: 'done', canceled: 'stopped' },
  out: { ready: 'Ready', running: null, done: 'Closed', stopped: 'Not planned' } };

export function githubIssues({
  apiKey = process.env.GITHUB_TOKEN, repo, team = 'GH', // repo: "owner/name"; team: the ticket id prefix (GH-12 is issue 12)
  fetchImpl = fetch, readyLabel = READY_LABEL, tokenOf = ghToken, // tokenOf: with no key, the token of the gh sign-in, read at the first call
  jobLabels = {}, defaultJob = 'build', designJob = null, designSkill = null, parentJob = 'review',
  states = {}, pushFrom = 'now', repos = null, repoInfo = null, teamRepos = {}, // teamRepos[team]: the repository a ticket with no repo: label lands in
  skipTitles = [], gateTitles = [], gateLabels = [], minRemaining = 5, now = () => Date.now(), limiter = null, // limiter: { hold, settle } (src/pr-limit.mjs writeLimiter)
} = {}) {
  const [owner, name] = String(repo ?? '').split('/');
  const rules = ticketRules({ jobLabels, defaultJob, designJob, designSkill, skipTitles, gateTitles, gateLabels });
  const map = statusMap(DEFAULT_STATES, states);
  // With one repository configured, a ticket with no repo: label is built in it.
  const fallbackRepo = teamRepos[team] ?? (repos?.length === 1 ? repos[0] : undefined);
  let key = apiKey || '';
  const token = () => {
    key ||= tokenOf();
    if (!key) throw new Error('github-issues: no GITHUB_TOKEN and gh is not signed in (run: gh auth login)');
    return key;
  };
  const call = limitedClient({ name: 'github-issues', url: API, headers: { get authorization() { return `bearer ${token()}`; } }, fetchImpl, now, minRemaining,
    remainingHeader: 'x-ratelimit-remaining', resetHeader: 'x-ratelimit-reset', resetScale: 1000,
    isLimited: (r, j) => r.status === 429 || (r.status === 403 && r.headers?.get?.('x-ratelimit-remaining') === '0') || !!j.errors?.some(e => e.type === 'RATE_LIMITED'),
    errorsOf: j => j.errors?.map(e => e.message) ?? null });
  // A mutation is a write to GitHub: it takes its turn from the limiter through write() (src/github-write.mjs), a read goes straight out.
  const gql = async (query, variables = {}) => {
    const go = async () => (await call({ query, variables: { o: owner, r: name, ...variables } })).data;
    return /^\s*mutation\b/.test(query) ? write(limiter, 'graphql.mutation', `${repo}:${query}:${JSON.stringify(variables)}`, go) : go();
  };
  const numOf = id => Number(String(id).split('-').at(-1));
  const idOfNum = n => `${team}-${n}`;
  const mark = key => `<!-- outcome-factory:${idOf(key)} -->`; // a comment's hidden mark: a repeat with the same key finds its own earlier one

  const FIELDS = `id number title body state stateReason createdAt updatedAt labels(first:50){nodes{name}}
    parent{number repository{nameWithOwner} labels(first:50){nodes{name}}} subIssues(first:1){totalCount} blockedBy(first:50){nodes{number state}}`;
  const ISSUES = `query($o:String!,$r:String!,$since:DateTime,$after:String){repository(owner:$o,name:$r){issues(first:100,after:$after,
    states:[OPEN,CLOSED],orderBy:{field:UPDATED_AT,direction:ASC},filterBy:{since:$since}){pageInfo{hasNextPage endCursor} nodes{${FIELDS}}}}}`;
  const ONE = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){${FIELDS}}}}`;
  const whole = wholeEvery(15 * 60_000, now); // a change that moves no updatedAt is read within 15 minutes and at start
  const lastState = new Map();

  const labelsOf = i => (i.labels?.nodes ?? []).map(l => l.name);
  // The status of an issue, in the shape statusMap reads: a name, and a type its defaults map.
  const stateOf = i => i.state === 'CLOSED'
    ? (i.stateReason === 'NOT_PLANNED' ? { name: 'Not planned', type: 'canceled' } : i.stateReason === 'DUPLICATE' ? { name: 'Duplicate', type: 'canceled' } : { name: 'Closed', type: 'completed' })
    : labelsOf(i).includes(readyLabel) ? { name: 'Ready', type: 'ready' } : { name: 'Open', type: 'backlog' };
  const admitted = i => labelsOf(i).includes(readyLabel) || (!!parentOf(i) && labelsOf(i.parent).includes(readyLabel));
  const parentOf = i => (i.parent && (!i.parent.repository || i.parent.repository.nameWithOwner === repo) ? idOfNum(i.parent.number) : null); // a parent in another repository is not read

  async function issue(id) { return (await gql(ONE, { n: numOf(id) }))?.repository?.issue ?? null; }
  async function nodeId(id) { const i = await issue(id); if (!i) throw new Error(`github-issues: no issue ${id} in ${repo}`); return i.id; }
  let repoId = null;
  const repositoryId = async () => (repoId ??= (await gql(`query($o:String!,$r:String!){repository(owner:$o,name:$r){id}}`)).repository.id);
  // A label's id by name, made in the repository when it is missing.
  const labelIds = new Map();
  async function labelId(label) {
    if (labelIds.has(label)) return labelIds.get(label);
    const found = (await gql(`query($o:String!,$r:String!,$l:String!){repository(owner:$o,name:$r){label(name:$l){id}}}`, { l: label })).repository.label?.id
      ?? (await gql(`mutation($i:CreateLabelInput!){createLabel(input:$i){label{id}}}`, { i: { repositoryId: await repositoryId(), name: label, color: 'ededed' } })).createLabel.label.id;
    labelIds.set(label, found);
    return found;
  }
  const addLabels = async (nid, names) => names.length && gql(`mutation($i:AddLabelsToLabelableInput!){addLabelsToLabelable(input:$i){clientMutationId}}`, { i: { labelableId: nid, labelIds: await Promise.all(names.map(labelId)) } });
  const dropLabels = async (nid, names) => names.length && gql(`mutation($i:RemoveLabelsFromLabelableInput!){removeLabelsFromLabelable(input:$i){clientMutationId}}`, { i: { labelableId: nid, labelIds: await Promise.all(names.map(labelId)) } });
  // One label of a kind (repo:, stream:) on an issue: any other label of that kind goes.
  const setOne = async (id, kind, v) => {
    const i = await issue(id);
    if (!i) throw new Error(`github-issues: no issue ${id} in ${repo}`);
    await dropLabels(i.id, labelsOf(i).filter(l => l.toLowerCase().startsWith(kind) && l !== `${kind}${v}`));
    if (!labelsOf(i).includes(`${kind}${v}`)) await addLabels(i.id, [`${kind}${v}`]);
  };
  const update = (nid, input) => gql(`mutation($i:UpdateIssueInput!){updateIssue(input:$i){issue{id}}}`, { i: { id: nid, ...input } });

  const api = {
    name: 'github-issues', stage: 'alpha', maintainer: 'Outcome Factory maintainers', pollSeconds: 30, parentJob, defaultJob,
    toTicket(i) {
      const id = idOfNum(i.number), labels = labelsOf(i), state = stateOf(i);
      const blocks = (i.blockedBy?.nodes ?? []), blockers = blocks.map(b => idOfNum(b.number)), closedBlockers = blocks.filter(b => b.state === 'CLOSED').map(b => idOfNum(b.number));
      const parent = parentOf(i), kids = (i.subIssues?.totalCount ?? 0) > 0;
      const { repo: tRepo, job, head, tail } = ticketParts({ title: i.title, body: i.body, labels, kids, parent, teamRepo: fallbackRepo, state, rules, map, repos, repoInfo, parentJob });
      return { id, title: i.title, ...(i.updatedAt ? { seen: i.updatedAt } : {}), ...(Number.isFinite(Date.parse(i.createdAt)) ? { created: Date.parse(i.createdAt) } : {}), team, ...(tRepo ? { repo: tRepo } : {}), ...(i.body != null ? { body: String(i.body).replace(/\n<!-- outcome-factory:create:[^>]*-->$/, '').slice(0, 100_000) } : {}),
        parent, blockers, closedBlockers, labels, roles: labels.filter(l => l.startsWith('role:')).map(l => l.slice(5)), rank: -i.number, priority: 0,
        outcome: parent ?? id, job, signed: i.state !== 'CLOSED' && isBacklog(state) && head /* an open outcome without the ready label holds its tree */, ...tail };
    },
    async pull(db) {
      const full = whole.due();
      return pullChanged({ db, name: 'github-issues', full,
        async page(since, after) {
          const got = (await gql(ISSUES, { since, after })).repository.issues;
          return { items: got.nodes, next: got.pageInfo.hasNextPage ? got.pageInfo.endCursor : null };
        },
        // An issue enters when it has the label, its parent has it, or the engine already holds it (removing the label parks it).
        // A whole read also leaves out an issue closed as not planned or duplicate that the engine never held.
        async visit(i, since) {
          const held = !!db?.ticket?.(idOfNum(i.number));
          if (!held && !admitted(i)) return null;
          if (!since && i.state === 'CLOSED' && i.stateReason !== 'COMPLETED' && !held) return null;
          return [{ source: 'github-issues', type: 'ticket.upsert', ticket: idOfNum(i.number), payload: api.toTicket(i) }];
        },
        onCommit() { if (full) whole.done(); },
      });
    },
    // create files an issue with the start label, so it starts, as a Linear ticket filed in Todo does.
    async create({ title, body, parent, blockers = [], job = null, kind = 'work', repo: tRepo = null, stream = null, roles = [], key: onceKey = null }) {
      // A retry after a fault past the create finds the issue its first try filed: its body ends with a hidden mark from the key.
      const tag = onceKey ? `<!-- outcome-factory:create:${idOf(onceKey)} -->` : null;
      if (tag) {
        const recent = (await gql(`query($o:String!,$r:String!){repository(owner:$o,name:$r){issues(first:30,states:[OPEN,CLOSED],orderBy:{field:CREATED_AT,direction:DESC}){nodes{number body}}}}`)).repository.issues.nodes;
        const earlier = recent.find(n => n.body?.endsWith(tag));
        if (earlier) {
          const id = idOfNum(earlier.number);
          for (const b of blockers) await api.block(b, id);
          return filed(api.toTicket(await issue(id)), job, kind);
        }
      }
      const names = [...fileLabels({ kind, job, repo: tRepo, stream, roles, defaultJob, gateLabels }), readyLabel];
      const input = { repositoryId: await repositoryId(), title, ...(body || tag ? { body: `${body ?? ''}${tag ? `\n${tag}` : ''}` } : {}), ...(names.length ? { labelIds: await Promise.all(names.map(labelId)) } : {}),
        ...(parent ? { parentIssueId: await nodeId(parent) } : {}) };
      const id = idOfNum((await gql(`mutation($i:CreateIssueInput!){createIssue(input:$i){issue{number}}}`, { i: input })).createIssue.issue.number);
      for (const b of blockers) await api.block(b, id);
      return filed(api.toTicket(await issue(id)), job, kind);
    },
    // Put a block: issue `blocked` is blocked by `blocker` (a repeat changes nothing).
    async block(blocker, blocked) {
      const i = await issue(blocked);
      if ((i?.blockedBy?.nodes ?? []).some(b => idOfNum(b.number) === blocker)) return;
      await gql(`mutation($i:AddBlockedByInput!){addBlockedBy(input:$i){issue{id}}}`, { i: { issueId: i.id, blockingIssueId: await nodeId(blocker) } });
    },
    async unblock(blocker, blocked) {
      const i = await issue(blocked);
      if (!(i?.blockedBy?.nodes ?? []).some(b => idOfNum(b.number) === blocker)) return;
      await gql(`mutation($i:RemoveBlockedByInput!){removeBlockedBy(input:$i){issue{id}}}`, { i: { issueId: i.id, blockingIssueId: await nodeId(blocker) } });
    },
    async updateBody(id, body) { await update(await nodeId(id), { body }); },
    async setTitle(id, title) { await update(await nodeId(id), { title }); },
    // The issue moved under another parent: it is a sub-issue of that one, and of no other (src/wait-link.mjs).
    async setParent(id, parent) { await gql(`mutation($i:AddSubIssueInput!){addSubIssue(input:$i){issue{id}}}`, { i: { issueId: await nodeId(parent), subIssueId: await nodeId(id), replaceParent: true } }); },
    async tick(id, line, text) {
      const i = await issue(id);
      const body = tickLine(i?.body, line, text);
      if (body !== null) await update(i.id, { body });
    },
    // A comment carries a hidden mark from its key. Before it posts, it looks for its own mark among the issue's comments, so a
    // repeat with the same key edits that comment instead of posting again. Only the mark is looked for: no comment is read as input.
    async comment(id, body, key) {
      const tag = mark(key), text = `${tag}\n${body.startsWith(MARKER) ? body : `${MARKER} ${body}`}`;
      const i = (await gql(`query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){id comments(last:100){nodes{id body}}}}}`, { n: numOf(id) }))?.repository?.issue;
      if (!i) throw new Error(`github-issues: no issue ${id} in ${repo}`);
      const mine = i.comments.nodes.find(c => c.body?.startsWith(tag));
      if (mine) return gql(`mutation($i:UpdateIssueCommentInput!){updateIssueComment(input:$i){issueComment{id}}}`, { i: { id: mine.id, body: text } });
      return gql(`mutation($i:AddCommentInput!){addComment(input:$i){clientMutationId}}`, { i: { subjectId: i.id, body: text } });
    },
    // The roles of a ticket: its `role:` labels. A ticket whose text asks the owner has owner-review too (src/roles.mjs withAsked).
    async roles(id) {
      const i = await issue(id);
      if (!i) throw new Error(`github-issues: no issue ${id} in ${repo}`);
      return withAsked(labelsOf(i).filter(l => l.startsWith('role:')).map(l => l.slice(5)), { title: i.title, body: i.body });
    },
    // The ticket's repository as its repo:<name> label; any other repo: label goes.
    async setRepo(id, r) { await setOne(id, 'repo:', r); },
    async setStream(id, s) { await setOne(id, 'stream:', s); },
    // A move to one of the five statuses. Ready reopens and adds the label; Open reopens and takes it off; the others close with their reason.
    async moveTo(id, status) {
      const want = statusKey(status), i = await issue(id);
      if (!i) return false;
      const ready = labelsOf(i).includes(readyLabel);
      if (want === 'ready' || want === 'open' || want === 'backlog') {
        if (i.state === 'CLOSED') await gql(`mutation($i:ReopenIssueInput!){reopenIssue(input:$i){issue{id}}}`, { i: { issueId: i.id } });
        if (want === 'ready' && !ready) await addLabels(i.id, [readyLabel]);
        if (want !== 'ready' && ready) await dropLabels(i.id, [readyLabel]);
        return true;
      }
      const reason = { closed: 'COMPLETED', done: 'COMPLETED', completed: 'COMPLETED', notplanned: 'NOT_PLANNED', canceled: 'NOT_PLANNED', cancelled: 'NOT_PLANNED', duplicate: 'DUPLICATE' }[want];
      if (!reason) return false;
      await gql(`mutation($i:CloseIssueInput!){closeIssue(input:$i){issue{id}}}`, { i: { issueId: i.id, stateReason: reason } });
      return true;
    },
    // One issue read now, as a pull reads it: a status write reads its ticket before and after (core.mjs). Null when there is none.
    async read(id) { const i = await issue(id); lastState.set(id, i ? stateOf(i) : null); return i ? api.toTicket(i) : null; },
    // Settings > Statuses: the five statuses the adapter names. Each write fits one by its name, so no write asks.
    async statuses() { return statusView(map, [['Ready', 'ready'], ['Open', 'backlog'], ['Closed', 'completed'], ['Not planned', 'canceled'], ['Duplicate', 'canceled']].map(([name, type]) => ({ name, type, team })), () => false); },
    setStates: s => map.set(s),
    push(db) {
      return pushStages({ db, name: 'github-issues', out: map.out, intentOut: DEFAULT_STATES.out, pushFrom, scopeOf: () => repo, moveTo: api.moveTo, read: api.read, comment: (...a) => this.comment(...a),
        statusOf: async id => { const i = await issue(id); return i ? stateOf(i).name : null; },
        inBacklog: async id => { if (!lastState.has(id)) await api.read(id); return isBacklog(lastState.get(id)); } });
    },
  };
  return api;
}

// The descriptor adapters/tracker/index.mjs lists: how the engine, setup and the fault counts know this tracker.
// signIn: with no key the adapter uses the gh sign-in, so setup checks that instead of a missing key.
export const descriptor = { kind: 'github-issues', connector: 'github', keyEnv: 'GITHUB_TOKEN', signIn: true, make: (config, { scope, limiter, designJob }) => githubIssues({ ...scope, ...(limiter && { limiter }), ...config, designJob }) };
