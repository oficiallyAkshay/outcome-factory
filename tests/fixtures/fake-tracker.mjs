// A fake tracker held in memory, for tests and dry runs. It keeps what it was asked to do.
export function fakeTracker({ prefix = 'FAKE' } = {}) {
  const created = [];
  const comments = [];
  return {
    name: 'fake',
    created,
    comments,
    async pull() {
      return created.map(t => ({ key: `fake:${t.id}`, source: 'fake', type: 'ticket.upsert', ticket: t.id,
        payload: { id: t.id, source: 'fake', title: t.title, parent: t.parent, blockers: t.blockers, job: t.job } }));
    },
    async comment(id, body) { comments.push({ id, body }); },
    async create({ title, body = null, parent = null, blockers = [], job = null }) {
      const t = { id: `${prefix}-${created.length + 1}`, title, body, parent, blockers, job };
      created.push(t);
      return { id: t.id };
    },
  };
}
