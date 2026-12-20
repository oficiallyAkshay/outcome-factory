// A fully filed outcome for a test: a finished session ticket serves each Done-when line, so its review runs (an outcome with a line
// no session ticket serves starts nothing: src/router.mjs holdReason). The tickets are `<outcome>-s<line>`; `sessionIds` names them.
export function filed(db, id, lines = db.lines(id).length, { source = 's', repo = 'r' } = {}) {
  for (let line = 1; line <= lines; line++) db.upsertTicket({ id: `${id}-s${line}`, source, parent: id, outcome: id, job: 'build', intent: 'closed', repo, line, title: `Build line ${line}` });
}
export const isSession = t => /-s\d+$/.test(t.id ?? t);
