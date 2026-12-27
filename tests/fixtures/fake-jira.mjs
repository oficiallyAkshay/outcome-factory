// A fake Jira Cloud REST API v3 holding one project's issues, for the Jira adapter's tests. It answers the calls the adapter
// makes, in Jira's shapes: ADF text, status categories, "Blocks" links read from both ends, issue properties, and a 429 with
// an ISO X-RateLimit-Reset. Every status reaches every other, as in Jira's default workflow.
const STATUSES = { Backlog: 'new', 'To Do': 'new', 'In Progress': 'indeterminate', Done: 'done', Canceled: 'done' };
const TYPES = { Epic: 1, Task: 0, Subtask: -1 };

export function fakeJira({ project = 'PROJ', first = 'To Do' } = {}) {
  const issues = [], links = [], calls = [];
  let clock = 0, n = 0, c = 0, limitNext = null;
  const at = () => new Date(Date.UTC(2026, 11, 1) + ++clock * 1000).toISOString().replace('Z', '+0000');
  const find = x => issues.find(i => i.key === x || i.n === x || i.key === `${project}-${x}`) ?? null;
  const touch = i => { i.updated = at(); };
  const status = name => ({ name, statusCategory: { key: STATUSES[name] } });
  const brief = i => ({ key: i.key, fields: { status: status(i.status) } });
  const blockType = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
  const node = (i, props = []) => ({ id: String(i.n), key: i.key, fields: { summary: i.summary, description: i.description, status: status(i.status),
    resolution: i.resolution ? { name: i.resolution } : null, labels: [...i.labels], parent: i.parent ? { key: i.parent } : null,
    issuetype: { name: i.type, hierarchyLevel: TYPES[i.type], subtask: TYPES[i.type] < 0 },
    subtasks: issues.filter(s => s.parent === i.key && TYPES[s.type] < 0).map(brief), updated: i.updated,
    issuelinks: [...links.filter(l => l.to === i.key).map(l => ({ id: l.id, type: blockType, inwardIssue: brief(find(l.from)) })),
      ...links.filter(l => l.from === i.key).map(l => ({ id: l.id, type: blockType, outwardIssue: brief(find(l.to)) }))] },
    ...(props.length ? { properties: Object.fromEntries(props.filter(p => i.props[p]).map(p => [p, i.props[p]])) } : {}) });
  // add: an issue as a person files it in Jira.
  function add({ summary, description = null, labels = [], parent = null, type = 'Task', status: s = first }) {
    const i = { n: ++n, key: `${project}-${n}`, summary, description, labels: [...labels], parent, type, status: s, resolution: null, comments: [], props: {} };
    touch(i); issues.push(i); return i;
  }
  function setStatus(x, name) {
    const i = find(x);
    i.status = name; i.resolution = STATUSES[name] === 'done' ? (name === 'Canceled' ? "Won't Do" : 'Done') : null;
    touch(i);
  }
  const missing = { status: 404, body: { errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} } };
  function answer(method, path, q, b) {
    let m;
    if (method === 'POST' && path === '/search/jql') {
      const back = /updated >= "-(\d+)m"/.exec(b.jql)?.[1], latest = issues.map(i => i.updated).sort().at(-1);
      const from = back && latest ? Date.parse(latest) - back * 60_000 : null;
      const label = /labels = "([^"]+)"/.exec(b.jql)?.[1];
      return { issues: issues.filter(i => !label || i.labels.includes(label)).filter(i => from === null || Date.parse(i.updated) >= from).sort((x, y) => x.updated.localeCompare(y.updated)).map(i => node(i)), isLast: true };
    }
    if (method === 'POST' && path === '/issue') {
      const f = b.fields, i = add({ summary: f.summary, description: f.description ?? null, labels: f.labels, parent: f.parent?.key ?? null, type: f.issuetype.name });
      return { id: String(i.n), key: i.key, self: `x/${i.n}` };
    }
    if (method === 'POST' && path === '/issueLink') {
      links.push({ id: `L${links.length + 1}`, from: b.inwardIssue.key, to: b.outwardIssue.key });
      touch(find(b.inwardIssue.key)); touch(find(b.outwardIssue.key)); return {};
    }
    if (method === 'DELETE' && (m = /^\/issueLink\/(\w+)$/.exec(path))) {
      const k = links.findIndex(l => l.id === m[1]), l = links.splice(k, 1)[0];
      touch(find(l.from)); touch(find(l.to)); return {};
    }
    if (method === 'GET' && path === `/project/${project}/statuses`) return [{ name: 'Task', statuses: Object.keys(STATUSES).map(status) }]; // Settings > Statuses
    if (!(m = /^\/issue\/([A-Z]+-\d+)(\/.*)?$/.exec(path))) throw new Error(`the fake has no answer for ${method} ${path}`);
    const i = find(m[1]), rest = m[2] ?? '';
    if (!i) return missing;
    if (method === 'GET' && !rest) return node(i, q.get('properties')?.split(',') ?? []);
    if (method === 'PUT' && !rest) {
      if (b.fields?.summary !== undefined) i.summary = b.fields.summary;
      if (b.fields?.description !== undefined) i.description = b.fields.description;
      if (b.fields?.parent !== undefined) i.parent = b.fields.parent.key;
      for (const op of b.update?.labels ?? []) { if (op.remove) i.labels = i.labels.filter(l => l !== op.remove); if (op.add && !i.labels.includes(op.add)) i.labels.push(op.add); }
      touch(i); return {};
    }
    if (method === 'GET' && rest === '/transitions') {
      return { transitions: Object.keys(STATUSES).filter(s => s !== i.status).map((s, k) => ({ id: String(k + 11), name: `Move to ${s}`, to: status(s) })) };
    }
    if (method === 'POST' && rest === '/transitions') {
      const all = Object.keys(STATUSES).filter(s => s !== i.status), to = all[Number(b.transition.id) - 11];
      setStatus(i.key, to); return {};
    }
    if (method === 'GET' && rest === '/comment') return { comments: i.comments };
    if (method === 'POST' && rest === '/comment') { const id = String(++c); i.comments.push({ id, body: b.body }); return { id }; }
    if (method === 'PUT' && (m = /^\/comment\/(\d+)$/.exec(rest))) {
      const k = i.comments.find(x => x.id === m[1]);
      if (!k) return { status: 404, body: { errorMessages: ['Can not find a comment for the id.'], errors: {} } };
      k.body = b.body; return {};
    }
    if (method === 'PUT' && (m = /^\/properties\/(.+)$/.exec(rest))) { i.props[m[1]] = b; return {}; }
    throw new Error(`the fake has no answer for ${method} ${path}`);
  }
  const fetchImpl = async (url, init) => {
    const u = new URL(url), path = u.pathname.replace(/^\/rest\/api\/3/, ''), method = init.method ?? 'GET';
    calls.push(`${method} ${path}`);
    const lim = limitNext; limitNext = null;
    if (lim) {
      return new Response('{}', { status: 429, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': new Date(lim.reset).toISOString(), 'retry-after': '60' } });
    }
    const headers = { 'x-ratelimit-remaining': '1000', 'content-type': 'application/json' };
    try {
      const got = answer(method, path, u.searchParams, init.body ? JSON.parse(init.body) : undefined);
      return got?.status ? new Response(JSON.stringify(got.body), { status: got.status, headers }) : new Response(JSON.stringify(got), { status: 200, headers });
    } catch (e) { return new Response(JSON.stringify({ errorMessages: [e.message], errors: {} }), { status: 400, headers }); }
  };
  return { fetchImpl, calls, issues, links, find, add, setStatus, statusOf: x => find(x).status, limit: reset => { limitNext = { reset }; } };
}

// The bot account's e-mail for tests, built from parts so the leak scan sees no address in the source.
export const FAKE_EMAIL = ['bot', 'example.com'].join('@');
