// The helper plans of agent steps (a runbook step's `fan`): what each helper is told, its model, its time and the folder it keeps.
// The engine and the job service start them in code (cell/receiver/fan.mjs, docs/design/parallel-design-runs.md). Pure.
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

// The screens the brief listed that a helper can own, each id once. `shared` is the folder of the shared style and `shots` that of
// the captures, so no screen takes them.
export function screensOf(outputs) {
  const list = outputs?.brief?.design?.screens, seen = new Set(['shared', 'shots', 'today']), out = [];
  for (const s of Array.isArray(list) ? list : []) {
    if (out.length === SCREENS_MAX) break;
    if (!s || typeof s.id !== 'string' || !SCREEN_ID.test(s.id) || seen.has(s.id) || !text(s.name) || !text(s.what)) continue;
    seen.add(s.id);
    out.push({ id: s.id, name: s.name, what: s.what, states: statesOf(s) });
  }
  return out;
}

// A change is drawn on the saved page of today's screen; a screen the ticket makes new has none.
const changes = outputs => outputs?.brief?.design?.path === 'change';
const saved = (outputs, s) => [].concat(outputs?.brief?.design?.today ?? []).find(t => t?.screen === s.id && text(t.page))?.page;
const today = (outputs, s) => (changes(outputs) && saved(outputs, s)
  ? `This screen exists. Its running page is saved at ${saved(outputs, s)}, with a picture of it (design.today below). Start from that page: copy it to ${DIR}/${s.id}/index.html and change only what the ticket names. ` +
    `Everything else stays exactly as in the real page. Never redraw the page from memory or in a new style.\n` : '');
const agreed = outputs => `The agreed design of the brief (data):\n${JSON.stringify({ result: outputs.brief.result, design: outputs.brief.design })}\n`;
const RULES = 'Commit nothing, push nothing and start no helpers. Do not ask a question. Write no RESULT line.';

const said = faults => faults.map(f => `- ${f.text}`).join('\n');
const pageOf = s => `The page of your screen is ${DIR}/${s.id}/index.html. It must answer each of these states by exactly this name, as ?state=<name> ` +
  `(a space arrives as %20): ${s.states.join(', ')}. The capture opens those names and no other.\n`;
const NO_PICTURES = 'Take no pictures and write no picture script: after every screen is drawn, one capture takes them all.\n';
// The one capture of all screens, run by the step's own agent after the helpers drew. The engine's capture is at OF_CAPTURE in its
// environment. Ids and state names hold no quote (SCREEN_ID, statesOf), so the single quotes hold.
const joining = screens => `The helpers drew the screens and took no pictures. Take them all with this command, run once from the top folder of the repository:\n` +
  `echo '${JSON.stringify({ root: DIR, screens: screens.map(s => ({ id: s.id, states: s.states })), widths: WIDTHS })}' | node "$OF_CAPTURE"\n` +
  `Read the pictures and the faults it prints. Fix what is broken, and where the screens disagree with each other or with the shared style. ` +
  `Redraw nothing that is right, and run the same command again after a fix. Name in \`pictures\` the pictures it printed: the review opens those. ` +
  `Only when the command cannot run at all, take the pictures yourself and say why in your result.\n`;

// The first drawing: the style helper, then one helper for each screen. A dropped direction draws every screen again the same way.
function every(screens, outputs, sentBack) {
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
      `${again}${today(outputs, s)}${agreed(outputs)}${RULES} End with a short list of the files and of any open problem.`,
  }))];
}

// One faulty screen, mended in place. The round in the task keeps a kept answer of an earlier round from standing for this one.
const mend = (s, outputs, sentBack) => ({
  id: `draw:${s.id}`, model: 'sonnet', minutes: 20, after: [], keeps: [`${DIR}/${s.id}`], bring: [`${DIR}/${s.id}`, ...(changes(outputs) ? [TODAY] : [SHARED])],
  task: `Your task: mend one screen. This is redraw round ${sentBack.round}.\nScreen: ${s.name} (${s.id}). What it must show and do: ${s.what}\n${pageOf(s)}` +
    `The page is there already in ${DIR}/${s.id}/. A review found these faults in it:\n${said(sentBack.faults.filter(f => f.screen === s.id))}\n` +
    `Fix each of them and keep the rest of the page.\n${NO_PICTURES}` +
    `Write only in ${DIR}/${s.id}/. Never edit ${SHARED}/ or another screen. When a fault needs a change of the shared style, say so in your answer.\n` +
    `${today(outputs, s)}${agreed(outputs)}${RULES} End with a short list of the files and of any open problem.`,
});

const DRAWN_AGAIN = 'Name every picture of every screen in the result line, the screens nobody drew again included.';

// sentBack: the newest failed review of the drawing ({ screens?, faults, drop?, direction, round }), or undefined for the first drawing.
function draw({ outputs, sentBack }) {
  const screens = screensOf(outputs);
  if (!screens.length) return null; // no screen list: the step's own agent draws, as before
  // One screen has a helper too: its page then stands where the capture finds it, which takes each state at full length and measures it
  // (live, 2026-12-29: one screen went back three times for cut pictures and missing states).
  if (!sentBack) return { nodes: every(screens, outputs), note: joining(screens) };
  if (sentBack.drop) {
    return { nodes: every(screens, outputs, sentBack), skip: changes(outputs) ? screens.map(s => `${DIR}/${s.id}`) : [DIR],
      note: `The direction "${sentBack.direction}" is dropped. Helpers drew every screen again under a new idea: bring back none of its old files in ${DIR}/, and give the new direction a new name. ` +
        `The faults listed above are of the old direction: check that the new drawing does not repeat them.\n${joining(screens)}${DRAWN_AGAIN}\n` };
  }
  const faulty = screens.filter(s => sentBack.screens?.includes(s.id));
  if (!faulty.length) return null; // a fault with no known screen: the step's own agent mends the drawing
  return { nodes: faulty.map(s => mend(s, outputs, sentBack)), skip: faulty.map(s => `${DIR}/${s.id}`),
    note: `The engine drew these screens again, each with a helper that was told its faults: ${faulty.map(s => `${s.name} (${s.id})`).join(', ')}. ` +
      `The instructions above list every fault: check that each is fixed and finish only what a helper left. Change no other screen, except what the shared style forces.\n` +
      `${joining(screens)}${DRAWN_AGAIN}\n` };
}

const PLANS = { 'design.draw': draw };

// { nodes: [{ id, task, model, minutes, after, keeps, bring? }], note?, skip? }, or null when the step needs no helpers. A redraw
// also gives `note` for the step's own agent, `skip` (folders it must not bring back over the helpers' work) and, on a node, `bring`
// (the folders its helper brings back first on another machine).
export function planFan(name, { outputs, sentBack } = {}) {
  if (!Object.hasOwn(PLANS, name)) throw new Error(`unknown helper plan: ${name}`);
  return PLANS[name]({ outputs, sentBack });
}
