// The product area and the change area of a design ticket, as data, and what each review round must open.
// Pure functions: they take what the brief agent wrote and never throw on odd input.

const str = v => (typeof v === 'string' ? v.trim() : '');
const list = v => (Array.isArray(v) ? v : []);
const uniq = a => [...new Set(a)];
const strings = v => uniq(list(v).map(str).filter(Boolean));
const drawn = screens => list(screens).filter(s => s && str(s.id)).map(s => ({ ...s, id: str(s.id) }));

// Entries with a known screen id, merged by id so a screen listed twice keeps all its parts.
function merge(rows, known, extra) {
  const by = new Map();
  for (const r of list(rows)) {
    const id = str(r?.id ?? r?.screen);
    if (!id || (known && !known.has(id))) continue;
    const e = by.get(id) || { ...(extra ? extra(r) : {}), parts: [] };
    e.parts = uniq([...e.parts, ...strings(r.parts)]);
    if (extra && e.because == null) Object.assign(e, extra(r));
    by.set(id, e);
  }
  return [...by.entries()].map(([id, e]) => ({ id, ...e }));
}

function written(outputs, screens) {
  const a = outputs?.brief?.design?.area;
  const ids = new Set(drawn(screens).map(s => s.id));
  if (!a || typeof a !== 'object') return { given: false, ids };
  const name = new Map(drawn(screens).map(s => [s.id, str(s.name) || s.id]));
  const product = [];
  for (const p of list(a.product)) {
    const id = str(p?.id);
    if (id && !product.some(x => x.id === id)) product.push({ id, name: str(p.name) || name.get(id) || id });
  }
  const changes = merge(list(a.changes).map(c => ({ ...c, id: c?.screen })), ids).map(c => ({ screen: c.id, parts: c.parts }));
  const changed = new Set(changes.map(c => c.screen));
  const affects = merge(
    list(a.affects).map(c => ({ ...c, id: c?.screen })), ids,
    r => ({ because: changed.has(str(r.because)) ? str(r.because) : null }),
  ).map(c => ({ screen: c.id, parts: c.parts, because: c.because }));
  const requirements = strings(a.requirements);
  return { given: !!(product.length || changes.length || affects.length || requirements.length), product, changes, affects, requirements, ids };
}

export function areaOf(outputs, screens) {
  const sc = drawn(screens);
  const w = written(outputs, screens);
  if (!w.given) return { product: sc.map(s => ({ id: s.id, name: str(s.name) || s.id })), changes: sc.map(s => ({ screen: s.id, parts: [] })), affects: [], requirements: [], given: false };
  const changes = w.changes.slice();
  // A drawn screen the brief did not place is still looked at: it counts as changed.
  const placed = new Set([...changes, ...w.affects].map(c => c.screen));
  for (const s of sc) if (!placed.has(s.id)) changes.push({ screen: s.id, parts: [] });
  return { product: w.product, changes, affects: w.affects.filter(a => !changes.some(c => c.screen === a.screen)), requirements: w.requirements, given: true };
}

export function areaGaps(outputs, screens) {
  const a = outputs?.brief?.design?.area;
  if (!a || typeof a !== 'object') return ['The brief has no design area.'];
  const known = new Set(drawn(screens).map(s => s.id));
  const gaps = [];
  if (!list(a.product).some(p => str(p?.id))) gaps.push('The area lists no product screens.');
  const changed = new Set(), placed = new Set();
  for (const c of list(a.changes)) {
    const id = str(c?.screen);
    if (!id) continue;
    placed.add(id);
    if (known.has(id)) changed.add(id);
    else gaps.push(`The changed screen "${id}" is not drawn.`);
  }
  for (const c of list(a.affects)) {
    const id = str(c?.screen);
    if (!id) continue;
    placed.add(id);
    if (!known.has(id)) gaps.push(`The affected screen "${id}" is not drawn.`);
    else if (!changed.has(str(c.because))) gaps.push(`The affected screen "${id}" names no changed screen as its reason.`);
  }
  for (const id of known) if (!placed.has(id)) gaps.push(`The drawn screen "${id}" is in neither the changes nor the affected screens.`);
  if (!strings(a.requirements).length) gaps.push('The area lists no requirements.');
  return uniq(gaps);
}

export function touchedBy(area, ids) {
  const out = uniq(list(ids).map(str).filter(Boolean));
  const changed = new Set(list(area?.changes).map(c => c.screen));
  const affects = list(area?.affects);
  for (let grew = true; grew;) {
    grew = false;
    for (const a of affects) {
      if (out.includes(a.screen)) continue;
      if (a.because == null ? out.some(i => changed.has(i)) : out.includes(a.because)) { out.push(a.screen); grew = true; }
    }
  }
  return out;
}

export function sourcesFor(screens, area) {
  const changed = list(area?.changes).map(c => c.screen);
  return drawn(screens).map(s => {
    const from = uniq(list(area?.affects).filter(a => a.screen === s.id).flatMap(a => (a.because == null ? changed.filter(c => c !== s.id) : [a.because])));
    return { id: s.id, states: s.states, ...(from.length && { from }), ...(s.part && { part: s.part }) };
  });
}

// The screen a picture path belongs to, matched exactly against the known ids.
function screenOf(path, ids) {
  const p = String(path);
  const m = p.match(/\/shots\/(.+)-[0-9a-f]{12}\//) || p.match(/\.report\/design\/([^/]+)\//);
  return m && ids.has(m[1]) ? m[1] : null;
}

export function reviewScope({ area, screens, drawn: shots = {}, before = null, faulted = null } = {}) {
  const all = drawn(screens).map(s => s.id);
  const paths = Object.keys(shots || {});
  if (!before) return { whole: true, open: paths, standing: [], screens: all };
  const ids = new Set(all);
  const scr = faulted == null ? all : touchedBy(area, faulted);
  const seen = new Set(Object.values(before));
  const open = [], standing = [];
  for (const p of paths) {
    const s = screenOf(p, ids);
    (s == null || scr.includes(s) || !seen.has(shots[p]) ? open : standing).push(p);
  }
  return { whole: false, open, standing, screens: scr };
}

export function scopeWords({ area, scope, last = false } = {}) {
  const out = [];
  const reqs = list(area?.requirements);
  if (scope?.whole || last) {
    if (last) out.push('This is the last look before the owner is asked. It covers the whole change area.');
    const ch = list(area?.changes).map(c => `${c.screen}${c.parts?.length ? ` (${c.parts.join(', ')})` : ''}`);
    if (ch.length) out.push(`Changed screens: ${ch.join('; ')}.`);
    const af = list(area?.affects).map(a => `${a.screen}${a.parts?.length ? ` (${a.parts.join(', ')})` : ''}${a.because ? `, because ${a.because} changed` : ''}`);
    if (af.length) out.push(`Affected screens: ${af.join('; ')}.`);
    if (reqs.length) out.push(`Requirements:\n${reqs.map((r, i) => `${i + 1}. ${r}`).join('\n')}`);
    out.push('Check the whole change area against each requirement and the owner\'s words. List every fault at once, so the next round finds nothing new.');
    if (reqs.length) out.push('Answer each requirement in `design.checked`, for example [{"requirement":1,"result":"met"}]. '
      + 'Give "later" to a requirement that no drawing can meet at this step, because only the owner or a later step settles it: his yes or his pick, that this review passes, the build, the merge or the release. '
      + '"later" is no fault and does not stop the pass. Never give it to what the pictures can show.');
  } else {
    out.push('Check only that the named faults are fixed, and what the fixes affect.');
    if (scope?.screens?.length) out.push(`Screens in scope: ${scope.screens.join(', ')}.`);
    if (scope?.open?.length) out.push(`Open these pictures:\n${scope.open.join('\n')}`);
    if (scope?.standing?.length) out.push(`These ${scope.standing.length} pictures did not change since a review covered them. They need no new look.`);
    out.push('Name the pictures you opened in `reviewed`.');
  }
  return out.join('\n');
}

// `later`: only the owner or a later step can settle it, so it never fails a drawing (live, 2026-12-30: "the owner says yes" and "the review
// has no blocking fault" were unmet in every round, and a direction was dropped for them). The owner reads these under his question.
const RESULTS = ['met', 'not met', 'later'];
const answered = checked => new Map(list(checked).filter(c => c && Number.isInteger(c.requirement) && RESULTS.includes(c.result)).map(c => [c.requirement, c.result]));
const withResult = (area, checked, result) => {
  const a = answered(checked);
  return list(area?.requirements).map((text, i) => ({ n: i + 1, text })).filter(r => a.get(r.n) === result);
};

export function requirementGaps(area, checked) {
  const a = answered(checked);
  return list(area?.requirements).map((_, i) => i + 1).filter(n => !a.has(n));
}

export const unmetOf = (area, checked) => withResult(area, checked, 'not met');
export const laterOf = (area, checked) => withResult(area, checked, 'later');
