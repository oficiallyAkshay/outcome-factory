// A fake GitHub GraphQL API holding one repository's issues, for the GitHub Issues adapter's tests. It answers the calls the
// adapter makes, with real-shaped rate-limit headers (x-ratelimit-reset in epoch seconds).
export function fakeGithubIssues({ repo = 'o/r' } = {}) {
  const issues = [], labels = [], calls = [];
  let clock = 0, n = 0, limitNext = null;
  const at = () => new Date(Date.UTC(2026, 11, 1) + ++clock * 1000).toISOString();
  const find = x => issues.find(i => i.id === x || i.number === x || `GH-${i.number}` === x) ?? null;
  const labelName = id => labels.find(l => l.id === id).name;
  const touch = i => { i.updatedAt = at(); };
  const node = i => i && ({ id: i.id, number: i.number, title: i.title, body: i.body, state: i.state, stateReason: i.stateReason, createdAt: i.createdAt, updatedAt: i.updatedAt,
    labels: { nodes: i.labels.map(name => ({ name })) }, parent: i.parent ? { number: i.parent, repository: { nameWithOwner: repo }, labels: { nodes: find(i.parent).labels.map(name => ({ name })) } } : null,
    subIssues: { totalCount: issues.filter(c => c.parent === i.number).length, nodes: issues.filter(c => c.parent === i.number).map(c => ({ number: c.number })) },
    blockedBy: { nodes: i.blockedBy.map(b => ({ number: b, state: find(b).state })) }, comments: { nodes: i.comments } });
  // add: an issue as a person files it on GitHub.
  function add({ title, body = null, labels: names = [], parent = null, state = 'OPEN', stateReason = null }) {
    const i = { id: `I_${++n}`, number: n, title, body, state, stateReason, labels: [...names], parent, blockedBy: [], comments: [], createdAt: at() };
    touch(i); issues.push(i); return i;
  }
  function answer(q, v) {
    const i = v.i;
    if (/createLabel/.test(q)) { const l = { id: `L_${labels.length + 1}`, name: i.name }; labels.push(l); return { createLabel: { label: { id: l.id } } }; }
    if (/createIssue/.test(q)) {
      const made = add({ title: i.title, body: i.body ?? null, labels: (i.labelIds ?? []).map(labelName), parent: i.parentIssueId ? find(i.parentIssueId).number : null });
      return { createIssue: { issue: { number: made.number } } };
    }
    if (/addLabelsToLabelable/.test(q)) { const x = find(i.labelableId); for (const l of i.labelIds.map(labelName)) if (!x.labels.includes(l)) x.labels.push(l); touch(x); return { addLabelsToLabelable: {} }; }
    if (/removeLabelsFromLabelable/.test(q)) { const x = find(i.labelableId), drop = i.labelIds.map(labelName); x.labels = x.labels.filter(l => !drop.includes(l)); touch(x); return { removeLabelsFromLabelable: {} }; }
    if (/updateIssueComment/.test(q)) { for (const x of issues) for (const c of x.comments) if (c.id === i.id) c.body = i.body; return { updateIssueComment: { issueComment: { id: i.id } } }; }
    if (/updateIssue/.test(q)) { const x = find(i.id); if (i.title !== undefined) x.title = i.title; if (i.body !== undefined) x.body = i.body; touch(x); return { updateIssue: { issue: { id: x.id } } }; }
    if (/addSubIssue/.test(q)) { const x = find(i.subIssueId); x.parent = find(i.issueId).number; touch(x); return { addSubIssue: { issue: { id: x.id } } }; }
    if (/addBlockedBy/.test(q)) { const x = find(i.issueId); x.blockedBy.push(find(i.blockingIssueId).number); touch(x); return { addBlockedBy: { issue: { id: x.id } } }; }
    if (/removeBlockedBy/.test(q)) { const x = find(i.issueId), b = find(i.blockingIssueId).number; x.blockedBy = x.blockedBy.filter(y => y !== b); touch(x); return { removeBlockedBy: { issue: { id: x.id } } }; }
    if (/closeIssue/.test(q)) { const x = find(i.issueId); x.state = 'CLOSED'; x.stateReason = i.stateReason ?? 'COMPLETED'; touch(x); return { closeIssue: { issue: { id: x.id } } }; }
    if (/reopenIssue/.test(q)) { const x = find(i.issueId); x.state = 'OPEN'; x.stateReason = 'REOPENED'; touch(x); return { reopenIssue: { issue: { id: x.id } } }; }
    if (/addComment/.test(q)) { const x = find(i.subjectId); x.comments.push({ id: `C_${x.number}_${x.comments.length + 1}`, body: i.body }); return { addComment: {} }; }
    if (/label\(name/.test(q)) return { repository: { label: labels.find(l => l.name === v.l) ?? null } };
    if (/issues\(/.test(q)) {
      const list = issues.filter(x => (!v.since || x.updatedAt >= v.since) && /states:\[OPEN,CLOSED\]/.test(q) || x.state === 'OPEN').sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
      return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: list.map(node) } } };
    }
    if (/issue\(number/.test(q)) return { repository: { issue: node(find(v.n)) } };
    if (/repository\(owner:\$o,name:\$r\)\{id\}/.test(q)) return { repository: { id: 'R_1' } };
    throw new Error(`the fake has no answer for ${q.slice(0, 60)}`);
  }
  const fetchImpl = async (_url, init) => {
    const { query, variables = {} } = JSON.parse(init.body);
    calls.push(query);
    const lim = limitNext; limitNext = null;
    const headers = new Headers({ 'x-ratelimit-remaining': lim ? '0' : '4999', 'x-ratelimit-reset': String(lim ? lim.reset / 1000 : 0) });
    if (lim) return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403, headers });
    try { return new Response(JSON.stringify({ data: answer(query, variables) }), { status: 200, headers }); }
    catch (e) { return new Response(JSON.stringify({ errors: [{ message: e.message }] }), { status: 200, headers }); }
  };
  // The adapter's status names: Ready (open, labeled for-of), Open, Closed, Not planned, Duplicate.
  const statusOf = x => { const i = find(x); return i.state === 'CLOSED' ? { NOT_PLANNED: 'Not planned', DUPLICATE: 'Duplicate' }[i.stateReason] ?? 'Closed' : i.labels.includes('for-of') ? 'Ready' : 'Open'; };
  function setStatus(x, name) {
    const i = find(x);
    i.state = ['Ready', 'Open'].includes(name) ? 'OPEN' : 'CLOSED';
    i.stateReason = { Closed: 'COMPLETED', 'Not planned': 'NOT_PLANNED', Duplicate: 'DUPLICATE' }[name] ?? null;
    i.labels = i.labels.filter(l => l !== 'for-of').concat(name === 'Ready' ? ['for-of'] : []);
    touch(i);
  }
  return { fetchImpl, calls, issues, find, add, statusOf, setStatus, limit: reset => { limitNext = { reset }; } };
}
