// The Linear tracker adapter: Linear holds what a ticket is (title, text, parent, blockers, order).
// It turns issues and comments into events; the engine never writes ticket text back, only comments.
const API = 'https://api.linear.app/graphql';

export function linear({ apiKey = process.env.LINEAR_API_KEY, team, fetchImpl = fetch, jobFor = () => 'build', outcomeFor = i => i.project?.name ?? team } = {}) {
  async function gql(query, variables) {
    const r = await fetchImpl(API, { method: 'POST', headers: { 'content-type': 'application/json', authorization: apiKey }, body: JSON.stringify({ query, variables }) });
    const j = await r.json();
    if (j.errors) throw new Error(`linear: ${j.errors.map(e => e.message).join('; ')}`);
    return j.data;
  }
  const ISSUES = `query($team:String!,$after:String){issues(first:100,after:$after,filter:{team:{key:{eq:$team}},state:{type:{nin:["canceled"]}}}){
    pageInfo{hasNextPage endCursor} nodes{identifier title sortOrder updatedAt state{type} parent{identifier} project{name}
    inverseRelations{nodes{type issue{identifier}}} comments(last:20){nodes{id body createdAt}}}}}`;

  return {
    name: 'linear',
    toTicket(i) {
      const blockers = i.inverseRelations.nodes.filter(r => r.type === 'blocks').map(r => r.issue.identifier);
      const done = ['completed'].includes(i.state.type);
      return { id: i.identifier, title: i.title, parent: i.parent?.identifier ?? null, blockers, rank: -i.sortOrder,
        outcome: outcomeFor(i), job: jobFor(i), ...(done ? { stage: 'done' } : {}) };
    },
    async pull() {
      const events = [];
      let after = null;
      do {
        const { issues } = await gql(ISSUES, { team, after });
        for (const i of issues.nodes) {
          events.push({ key: `linear:${i.identifier}:${i.updatedAt}`, source: 'linear', type: 'ticket.upsert', ticket: i.identifier, payload: this.toTicket(i) });
          for (const c of i.comments.nodes) events.push({ key: `linear:comment:${c.id}`, source: 'linear', type: 'note', ticket: i.identifier, payload: { text: c.body } });
        }
        after = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
      } while (after);
      return events;
    },
    async comment(issueId, body) {
      return gql(`mutation($i:String!,$b:String!){commentCreate(input:{issueId:$i,body:$b}){success}}`, { i: issueId, b: body });
    },
  };
}
