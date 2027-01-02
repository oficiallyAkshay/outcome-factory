// The helper plans of agent steps (a runbook step's `fan`): what each helper is told, its model, its time and the folder it keeps.
// The engine and the job service start them in code (cell/receiver/fan.mjs, docs/design/parallel-design-runs.md). Pure.
import { areaOf, sourcesFor, touchedBy } from './design-area.mjs';
const SCREEN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SCREENS_MAX = 40;
const DIR = '.report/design';
const SHARED = `${DIR}/shared`;
const TODAY = `${DIR}/today`; // today's screens as they run (a saved page and a picture), when the work changes a screen that exists
const STATES_MAX = 12;
const WIDTHS = [390, 1500];

const text = v => typeof v === 'string' && v.trim().length > 0;

// The state names as the capture takes them; none listed is the one state "full". The drawing helpers and the capture both
// use these names.
function statesOf(screen) {
  const out = new Map();
  for (const state of Array.isArray(screen?.states) ? screen.states : []) {
    if (typeof state !== 'string' || out.size === STATES_MAX) continue;
    const name = state.replace(/[^A-Za-z0-9 _-]+/g, ' ').replace(/\s+/g, ' ').replace(/^[ _-]+/, '').slice(0, 40).trim();
    if (name && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), name);
  }
  return out.size ? [...out.values()] : ['full'];
}

// A change that only removes or alters one part of a screen names it: `part` is the CSS selector of what holds the change, and
// its pictures are cut to it; `unchanged` says what stays as it is. The selector goes into a quoted shell word, so it holds no
// single quote.
function partOf(screen) {
  const part = text(screen.part) ? screen.part.trim() : '';
  if (!part || part.length > 160 || part.includes("'")) return {};
  return { part, ...(text(screen.unchanged) && { unchanged: screen.unchanged.trim().replace(/\s+/g, ' ').slice(0, 200) }) };
}

// The line under a look question whose pictures are cut to a part, or ''.
export function partsLine(outputs) {
  return screensOf(outputs).filter(s => s.part).map(s => `${s.name}: the pictures show only the part that changes, cut from the real screen (today- is how it looks now). ` +
    `Not changed: ${(s.unchanged ?? 'everything outside that part').replace(/[.\s]+$/, '')}.`).join(' ');
}

// The screens the brief listed that a helper can own, each id once. `shared` is the folder of the shared style and `shots` that of
// the captures, so no screen takes them.
export function screensOf(outputs) {
  const list = outputs?.brief?.design?.screens, seen = new Set(['shared', 'shots', 'today']), out = [];
  for (const s of Array.isArray(list) ? list : []) {
    if (out.length === SCREENS_MAX) break;
    if (!s || typeof s.id !== 'string' || !SCREEN_ID.test(s.id) || seen.has(s.id) || !text(s.name) || !text(s.what)) continue;
    seen.add(s.id);
    out.push({ id: s.id, name: s.name, what: s.what, states: statesOf(s), ...partOf(s) });
  }
  return out;
}

// A change is drawn on the saved page of today's screen; a screen the ticket makes new has none.
const changes = outputs => outputs?.brief?.design?.path === 'change';
const saved = (outputs, s) => [].concat(outputs?.brief?.design?.today ?? []).find(t => t?.screen === s.id && text(t.page))?.page;
export const REDESIGN_DRAW = "This ticket is a redesign: change the layout, order and navigation of a screen as far as its job needs. The rule to change only what the ticket names and to keep "
  + "everything else as in today's page does not hold. Start from the saved page of each screen and keep the app's own style tokens, parts and real content.\n";
const today = (outputs, s, redesign) => (changes(outputs) && saved(outputs, s)
  ? redesign ? `This screen exists. Its running page is saved at ${saved(outputs, s)}, with a picture of it (design.today below). Copy it to ${DIR}/${s.id}/index.html as your start. ${REDESIGN_DRAW}`
    : `This screen exists. Its running page is saved at ${saved(outputs, s)}, with a picture of it (design.today below). Start from that page: copy it to ${DIR}/${s.id}/index.html and change only what the ticket names. ` +
    `Everything else stays exactly as in the real page. Never redraw the page from memory or in a new style.\n` : '');
const agreed = outputs => `The agreed design of the brief (data):\n${JSON.stringify({ result: outputs.brief.result, design: outputs.brief.design })}\n`;
const RULES = 'Commit nothing, push nothing and start no helpers. Do not ask a question. Write no RESULT line.';

const pageOf = s => `The page of your screen is ${DIR}/${s.id}/index.html. It must answer each of these states by exactly this name, as ?state=<name> ` +
  `(a space arrives as %20): ${s.states.join(', ')}. The capture opens those names and no other.\n`;
const NO_PICTURES = 'Take no pictures and write no picture script: after every screen is drawn, one capture takes them all.\n';
// The one capture of all screens, run by the step's own agent. The engine's capture is at OF_CAPTURE in its environment. Ids and
// state names hold no quote (SCREEN_ID, statesOf), so the single quotes hold. A screen's `from` names the screens that affect it:
// the capture takes it again when one of them changed. A redraw fixes only what its edit broke, so no other screen is touched.
const capture = (screens, area, { helpers, redraw }) =>
  `${helpers ? 'The helpers drew the screens and took no pictures. Take them all' : 'Take the pictures of all screens'} with this command, run once from the top folder of the repository:\n` +
  `echo '${JSON.stringify({ root: DIR, screens: sourcesFor(screens, area), widths: WIDTHS })}' | node "$OF_CAPTURE"\n` +
  `It retakes only the pictures of a screen whose page or style changed, and prints the others again as reused. Name every picture it printed in \`pictures\`, the reused ones too: the review opens those. ` +
  `Read the new pictures and the faults it prints. ${redraw ? 'Fix what your edit broke.' : 'Fix what is broken, and where the screens disagree with each other or with the shared style. Redraw nothing that is right.'} ` +
  `Run the same command again after a fix. Only when the command cannot run at all, take the pictures yourself and say why in your result.\n`;

// The first drawing: the style helper, then one helper for each screen. A dropped direction draws every screen again the same way.
function every(screens, outputs, sentBack, redesign) {
  const drop = !!sentBack;
  const again = drop ? `This is redraw round ${sentBack.round}. A review failed the direction "${sentBack.direction}" too often: leave that direction and take a new idea. Old files may be in your folder: replace them.\n` : '';
  const style = {
    id: 'style', model: 'sonnet', minutes: 10, after: [], keeps: [SHARED],
    task: `Your task: write the shared style that every screen uses, from the direction of the brief: the tokens and the shared components. ` +
      `Put it in ${SHARED}/: one stylesheet and, when needed, one file of shared parts. Draw no screen.\nThe screens: ${screens.map(s => `${s.name} (${s.id})`).join(', ')}.\n` +
      `${again}${agreed(outputs)}${RULES} End with a list of the files and of the class and token names.`,
  };
  // A change has no style to invent: each saved page holds the app's own tokens and parts. One screen shares its style with none.
  const change = changes(outputs), alone = screens.length < 2, own = change || alone;
  return [...(own ? [] : [style]), ...screens.map(s => ({
    id: `draw:${s.id}`, model: 'sonnet', minutes: 20, after: own ? [] : ['style'], keeps: [`${DIR}/${s.id}`], ...(change && { bring: [TODAY] }),
    task: `Your task: draw one screen.\nScreen: ${s.name} (${s.id}). What it must show and do: ${s.what}\n${pageOf(s)}` +
      `${alone ? `Write only in ${DIR}/${s.id}/.\n` : `Other helpers draw these screens now: ${screens.filter(o => o !== s).map(o => o.name).join(', ')}. Write only in ${DIR}/${s.id}/. Never edit ${SHARED}/ or another screen. When the shared style lacks something, say so in your answer.\n`}` +
      `${change ? `The whole page of your screen is that file, with the app's own tokens and parts, and it` : alone ? `Draw the whole page of your screen as that file, with its styles beside it. It` : `Draw the whole page of your screen as that file. It uses the files in ../shared/ and`} shows a state from its address.\n${NO_PICTURES}` +
      `${again}${today(outputs, s, redesign)}${agreed(outputs)}${RULES} End with a short list of the files and of any open problem.`,
  }))];
}

// sentBack: the newest failed review of the drawing ({ screens?, faults, drop?, direction, round }), undefined for the first drawing
// and null after the owner's later words. Helpers draw only where every screen is new: the first drawing, and
// a dropped direction. Any other redraw is an edit by the step's own agent, which knows the pages (drawNote).
function draw({ outputs, sentBack, redesign }) {
  const screens = screensOf(outputs);
  if (!screens.length) return null; // no screen list: the step's own agent draws
  // One screen has a helper too: its page then stands where the capture finds it, which takes each state at full length and measures it
  // (live, 2026-12-29: one screen went back three times for cut pictures and missing states).
  if (sentBack === undefined) return { nodes: every(screens, outputs, undefined, redesign) };
  if (!sentBack?.drop) return null;
  return { nodes: every(screens, outputs, sentBack, redesign), skip: changes(outputs) ? screens.map(s => `${DIR}/${s.id}`) : [DIR] };
}

const called = list => list.map(s => `${s.name} (${s.id})`).join(', ');
const IN_PLACE = `Edit the pages that are in ${DIR}/ in place. Do not read the ticket again and do not draw a screen anew.`;

// What a redraw after a failed review may change: the faulty screens, and those their change can affect. `sentBack.screens` is there
// only when every fault names a screen.
function edit(screens, area, sentBack) {
  const faulty = screens.filter(s => sentBack.screens?.includes(s.id));
  if (!faulty.length) {
    return sentBack.faults?.length
      ? `${IN_PLACE} Not every fault names a screen: fix each fault where you see it, and change nothing the faults do not ask for.\n` : '';
  }
  const touched = touchedBy(area, faulty.map(s => s.id));
  const near = screens.filter(s => touched.includes(s.id) && !faulty.includes(s));
  return `${IN_PLACE}\nEdit these screens, which have the faults: ${called(faulty)}. ` +
    (near.length ? `Their change can affect these screens: ${called(near)}. Look at them, and edit them only when a fix forces it. ` : '') +
    'Change no other screen.\n';
}

// What the step's own agent reads for a drawing, with helpers or without: what it may change and the one command that takes the
// pictures. '' when the brief lists no screen. `helpers`: the engine drew the screens with helpers first.
export function drawNote({ outputs, sentBack, helpers = false, redesign = false } = {}) {
  const screens = screensOf(outputs);
  if (!screens.length) return '';
  const area = areaOf(outputs, screens), drop = !!sentBack?.drop, redraw = sentBack !== undefined && !drop;
  const before = drop
    ? `The direction "${sentBack.direction}" is dropped. ${helpers ? 'Helpers drew every screen again under a new idea' : 'Draw every screen again under a new idea'}: bring back none of its old files in ${DIR}/, and give the new direction a new name. ` +
      `The faults listed above are of the old direction: check that the new drawing does not repeat them.\n`
    : sentBack === null ? `The owner's words sent the drawing back. ${IN_PLACE} Change what those words name, and nothing else.\n`
      : sentBack ? edit(screens, area, sentBack) : '';
  return (redesign && changes(outputs) ? REDESIGN_DRAW : '') + before + capture(screens, area, { helpers, redraw });
}

const PLANS = { 'design.draw': draw };

// { nodes: [{ id, task, model, minutes, after, keeps, bring? }], skip? }, or null when the step needs no helpers. A dropped direction
// also gives `skip` (folders the step's agent must not bring back over the helpers' work). `bring` on a node: the folders its helper
// brings back first on another machine.
export function planFan(name, { outputs, sentBack, redesign = false } = {}) {
  if (!Object.hasOwn(PLANS, name)) throw new Error(`unknown helper plan: ${name}`);
  return PLANS[name]({ outputs, sentBack, redesign });
}
