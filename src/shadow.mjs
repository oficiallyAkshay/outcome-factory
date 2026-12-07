// Shadow mode: compare the order an old worker would start tickets in with the order this engine picks.
// Neither side acts on the other; the report says, ticket by ticket, where they agree.
export function compare(oldOrder, newOrder, top = 10) {
  const a = oldOrder.slice(0, top), b = newOrder.slice(0, top);
  const rows = [...new Set([...a, ...b])].map(id => ({ id, old: a.indexOf(id) + 1 || null, new: b.indexOf(id) + 1 || null }));
  const both = rows.filter(r => r.old && r.new).length;
  return { top, agree: both, only_old: rows.filter(r => !r.new).map(r => r.id), only_new: rows.filter(r => !r.old).map(r => r.id), first_match: a[0] === b[0], rows };
}
