// A Done-when line about something seen is met only after the review compares the live app with the approved mock (2026-12-19: the
// checking and failed states of a card could not be compared, and the line was met on the states that happened to occur).
// The review opens the live app headless, takes a screenshot of that part on real data for each state of the mock (on a card
// seeded into that state when no live card is in it), puts it beside the mock and lists each difference. Its line entry carries
//   "screens": [{ "state", "image", "card": "live"|"seeded", "differences": [...] } | { "state", "notChecked": "<why>" }]
// A met with no screenshot, with a state of the mock not read, or with a state not checked goes back; a difference keeps the line
// open and files a fix ticket under it. The screenshots are kept and named in the line's evidence.
import { pictured } from './pictures.mjs';

// A line's own mock: a `Mock:` row under it (`Mock: <where it is>[; states: idle, checking, failed]`).
const MOCK_ROW = /(?:^|\n|\s)\**Mock\**:\s*([^\n]+)/i;
// With a mock on the outcome (src/seen-build.mjs hasMock), a line that names a part of a screen is about something seen too.
const SCREEN_WORDS = /\b(?:screens?|pages?|panes?|views?|cards?|buttons?|menus?|dialogs?|mock|layout|looks?)\b/i;

// The mock of a line, { states } (one unnamed state when the row names none), or null when the line is about nothing seen.
// `entry`: the review's answer for the line (it may say "seen": true); `outcomeMock`: the outcome or one above it has a mock.
export function mockOf(line, entry, outcomeMock = false) {
  const own = `${line?.text ?? ''}\n${line?.detail ?? ''}`.match(MOCK_ROW);
  const states = own ? (own[1].match(/\bstates?:\s*([^;]+)/i)?.[1] ?? '').split(',').map(s => s.trim()).filter(Boolean) : [];
  if (own || entry?.seen === true || (outcomeMock && SCREEN_WORDS.test(String(line?.text ?? '')))) return { states: states.length ? states : [null] };
  return null;
}

const sameState = (a, b) => a == null || String(a).trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const shot = s => typeof s?.image === 'string' && s.image.trim();

// The faults of the review's seen lines, one plain sentence each; empty when they hold. `lines`: the outcome's stored lines.
// `kept(image)`: whether the engine could keep that picture (a file in the review's folder, or a data or web address).
export function seenLineFaults(r, lines, { outcomeMock = false, kept = () => true } = {}) {
  const out = [];
  for (const l of r?.lines ?? []) {
    const mock = mockOf(lines.find(x => x.line === l?.line), l, outcomeMock);
    if (!mock) continue;
    const at = `line ${l.line}`, screens = Array.isArray(l.screens) ? l.screens : [];
    const read = screens.filter(s => shot(s) && kept(s.image));
    if (l.result === 'met' && !read.length) { out.push(`${at} is about something seen and is met with no screenshot of the live app in "screens"`); continue; }
    for (const s of screens) if (shot(s) && !['live', 'seeded'].includes(s.card)) out.push(`${at} has a screenshot${s.state ? ` of ${s.state}` : ''} with no "card": "live" or "seeded"`);
    for (const s of screens) if (shot(s) && !kept(s.image)) out.push(`${at} names the screenshot ${s.image}, which is not a picture in your folder`);
    if (l.result !== 'met' && !screens.length) continue;
    for (const state of mock.states) {
      const got = screens.filter(s => sameState(state, s?.state));
      const name = state ?? 'the mock';
      if (!got.length) out.push(`${at}: the mock's state ${name} has no reading: give a screenshot on a card seeded into it, or "notChecked" with the reason`);
      else if (l.result === 'met' && !got.some(s => shot(s) && kept(s.image))) out.push(`${at} is met, but the state ${name} was not checked (${got.map(s => s.notChecked).filter(Boolean).join('; ') || 'no screenshot'}): a line is never met on only the states that happened to occur`);
    }
  }
  return out;
}

export const SEEN_LINE_BACK = faults => `The engine refused your answer on a line about something seen: ${faults.join('; ')}. `
  + 'For such a line, open the live app headless, take a screenshot of that part on real data for each state of the approved mock (on a card seeded into that state when no live card is in it), put it beside the mock and list each difference. '
  + 'Give it in the line entry as "screens":[{"state":"<state>","image":"<path of the picture in your folder>","card":"live"|"seeded","differences":["<one difference>"]}], or {"state":"<state>","notChecked":"<why>"} for a state you could not reach. '
  + 'The line is met only with a screenshot of every state and no difference. Send the whole RESULT line again.';

// The review's answer with its seen lines settled: a line whose screens list a difference is not met, and a fix ticket under it
// lists them, unless a ticket of the review already serves it. The screenshots are kept and named in the line's evidence.
// Returns { r, screens: [{ line, screens: [{ state, card, image, name?, differences }] }] }.
export function settleSeen(db, dir, r, lines, { outcomeMock = false, repoOf = () => null } = {}) {
  const tickets = [...(r.tickets ?? [])], kept = [];
  const out = (r.lines ?? []).map(l => {
    const line = lines.find(x => x.line === l?.line);
    if (!mockOf(line, l, outcomeMock) || !Array.isArray(l.screens)) return l;
    const shown = l.screens.filter(shot).map(s => {
      const p = pictured(db, dir, { image: s.image });
      return { state: s.state ?? null, card: s.card, image: p.image ?? null, ...(p.picture ? { name: p.picture.name } : {}), differences: (Array.isArray(s.differences) ? s.differences : []).map(d => String(d).replace(/\s+/g, ' ').trim()).filter(Boolean) };
    });
    kept.push({ line: l.line, screens: shown });
    const names = shown.map(s => `${s.state ?? 'screen'} (${s.card}${s.name ? `, ${s.name}` : ''})`).join(', ');
    const evidence = [l.evidence, names && `Screens: ${names}`].filter(Boolean).join(' ');
    const diffs = shown.flatMap(s => s.differences.map(d => (s.state ? `${s.state}: ${d}` : d)));
    if (!diffs.length) return { ...l, evidence };
    if (!tickets.some(t => [t.line].flat().includes(l.line))) {
      const repo = repoOf(l.line);
      tickets.push({ title: `Make it match the approved mock: ${line?.text ?? `line ${l.line}`}`.slice(0, 200), line: l.line, ...(repo ? { repo } : {}),
        body: ['The outcome review put the live app beside the approved mock and found these differences.', '', ...diffs.map(d => `- ${d}`), '', 'Done when', '- The live app matches the approved mock in every state listed above.'].join('\n') });
    }
    return { ...l, result: 'not met', evidence, value: l.value ?? `${diffs.length} difference${diffs.length > 1 ? 's' : ''} from the mock` };
  });
  const open = out.some((l, i) => l !== r.lines[i] && l.result === 'not met');
  return { r: { ...r, lines: out, tickets, ...(open && ['met', 'wait'].includes(r.verdict) ? { verdict: 'more' } : {}) }, screens: kept };
}
