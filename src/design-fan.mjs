// The helper plans of agent steps (a runbook step's `fan`): what each helper is told, its model, its time and the folder it keeps.
// The engine and the job service start them in code (cell/receiver/fan.mjs, docs/design/parallel-design-runs.md). Pure.
import { KINDS, WIDTHS, statesOf, sharedBrief, earlyNodes, reviewPlan, finalPlan } from './design-lanes.mjs';

const SCREEN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SCREENS_MAX = 40;
const DIR = '.report/design';
const SHARED = `${DIR}/shared`;

const text = v => typeof v === 'string' && v.trim().length > 0;

// The screens the brief listed that a helper can own, each id once. `shared` is the folder of the shared style and `shots` that of
// the captures, so no screen takes them.
export function screensOf(outputs) {
  const list = outputs?.brief?.design?.screens, seen = new Set(['shared', 'shots']), out = [];
  for (const s of Array.isArray(list) ? list : []) {
    if (out.length === SCREENS_MAX) break;
    if (!s || typeof s.id !== 'string' || !SCREEN_ID.test(s.id) || seen.has(s.id) || !text(s.name) || !text(s.what)) continue;
    seen.add(s.id);
    out.push({ id: s.id, name: s.name, what: s.what, states: statesOf(s), kind: KINDS.includes(s.kind) ? s.kind : 'page' });
  }
  return out;
}

const agreed = outputs => `The agreed design of the brief (data):\n${JSON.stringify({ result: outputs.brief.result, design: outputs.brief.design })}\n`;
const RULES = 'Commit nothing, push nothing and start no helpers. Do not ask a question. Write no RESULT line.';

const said = faults => faults.map(f => `- ${f.text}`).join('\n');
const pageOf = s => `The page of your screen is ${DIR}/${s.id}/index.html. It must answer each of these states by exactly this name, as ?state=<name> ` +
  `(a space arrives as %20): ${s.states.join(', ')}. The capture opens those names and no other.\n`;
// The one way an agent takes pictures: the engine's capture, whose path is OF_CAPTURE in its environment. Ids and state names
// hold no quote (SCREEN_ID, statesOf), so the single quotes hold.
const captureOf = screens => `echo '${JSON.stringify({ root: DIR, screens: screens.map(s => ({ id: s.id, states: s.states })), widths: WIDTHS })}' | node "$OF_CAPTURE"`;
const OWN_NONE = 'Write no picture script of your own and start no browser of your own.';
const shootOne = s => `For the pictures and the measured faults, run this from the top folder of the repository:\n${captureOf([s])}\n` +
  `Read the pictures and the faults it prints, fix what is wrong, and run it again after a fix. ${OWN_NONE}\n`;
// What the step's own agent is told after helpers drew.
const joining = screens => `The helpers drew the screens, and the engine captures and checks each one. Run this once for all screens, from the top folder of the repository:\n${captureOf(screens)}\n` +
  `Look only at whether the screens agree with each other and with the shared style, and fix only that. Redraw nothing that is right. ` +
  `Run the same command again after a fix. ${OWN_NONE} Name in \`pictures\` the pictures that command printed.\n`;
const briefOf = outputs => outputs?.brief?.design ?? null;
// A plan that draws: its helpers, and for each drawn screen the early capture and checks, which block nothing. The step's agent
// waits for the drawing helpers alone.
const drawing = (helpers, screens, outputs) => ({ at: 14, shared: sharedBrief(briefOf(outputs)), nodes: [...helpers, ...earlyNodes(screens)], mainAfter: helpers.map(n => n.id) });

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
  return [style, ...screens.map(s => ({
    id: `draw:${s.id}`, model: 'sonnet', minutes: 20, after: ['style'], keeps: [`${DIR}/${s.id}`],
    task: `Your task: draw one screen.\nScreen: ${s.name} (${s.id}). What it must show and do: ${s.what}\n${pageOf(s)}` +
      `Other helpers draw these screens now: ${screens.filter(o => o !== s).map(o => o.name).join(', ')}. Write only in ${DIR}/${s.id}/. Never edit ${SHARED}/ or another screen. When the shared style lacks something, say so in your answer.\n` +
      `Draw the whole page of your screen as that file. It uses the files in ../shared/ and shows a state from its address.\n${shootOne(s)}` +
      `${again}${agreed(outputs)}${RULES} End with a short list of the files and of any open problem.`,
  }))];
}

// One faulty screen, mended in place. The round in the task keeps a kept answer of an earlier round from standing for this one.
const mend = (s, outputs, sentBack) => ({
  id: `draw:${s.id}`, model: 'sonnet', minutes: 20, after: [], keeps: [`${DIR}/${s.id}`], bring: [`${DIR}/${s.id}`, SHARED],
  task: `Your task: mend one screen. This is redraw round ${sentBack.round}.\nScreen: ${s.name} (${s.id}). What it must show and do: ${s.what}\n${pageOf(s)}` +
    `The page is there already in ${DIR}/${s.id}/. A review found these faults in it:\n${said(sentBack.faults.filter(f => f.screen === s.id))}\n` +
    `Fix each of them and keep the rest of the page.\n${shootOne(s)}` +
    `Write only in ${DIR}/${s.id}/. Never edit ${SHARED}/ or another screen. When a fault needs a change of the shared style, say so in your answer.\n` +
    `${agreed(outputs)}${RULES} End with a short list of the files and of any open problem.`,
});

const DRAWN_AGAIN = 'Name every picture of every screen in the result line, the screens nobody drew again included.';

// sentBack: the newest failed review of the drawing ({ screens?, faults, drop?, direction, round }), undefined for the first drawing,
// null after later words of the owner (the step's own agent then mends the drawing).
function draw({ outputs, sentBack }) {
  const screens = screensOf(outputs);
  if (screens.length < 2 || sentBack === null) return null; // one screen is drawn by the step's own agent, as before
  if (!sentBack) return { ...drawing(every(screens, outputs), screens, outputs), note: joining(screens) };
  if (sentBack.drop) {
    return { ...drawing(every(screens, outputs, sentBack), screens, outputs), skip: [DIR],
      note: `The direction "${sentBack.direction}" is dropped. Helpers drew every screen again under a new idea: bring back none of its old files in ${DIR}/, and give the new direction a new name. ` +
        `The faults listed above are of the old direction: check that the new drawing does not repeat them.\n${joining(screens)}${DRAWN_AGAIN}\n` };
  }
  const faulty = screens.filter(s => sentBack.screens?.includes(s.id));
  if (!faulty.length) return null; // a fault with no known screen: the step's own agent mends the drawing
  return { ...drawing(faulty.map(s => mend(s, outputs, sentBack)), faulty, outputs), skip: faulty.map(s => `${DIR}/${s.id}`),
    note: `The engine drew these screens again, each with a helper that was told its faults: ${faulty.map(s => `${s.name} (${s.id})`).join(', ')}. ` +
      `The instructions above list every fault: finish only one that a helper left. Change no other screen, except what the shared style forces.\n` +
      `${joining(screens)}${DRAWN_AGAIN}\n` };
}

// The review and the final pass read the drawn screens; with no screen listed the step's own agent does it alone, as before.
const reading = plan => ({ outputs }) => {
  const screens = screensOf(outputs);
  return screens.length ? plan({ outputs, screens }) : null;
};

const PLANS = { 'design.draw': draw, 'design.review': reading(reviewPlan), 'design.final': reading(finalPlan) };

// { nodes, at?, mainAfter?, shared?, reads?, note?, skip? }, or null when the step needs no helpers. A node is a helper with a `task`
// ({ id, task, model, minutes, after, keeps, bring? }), a capture or a check (src/design-lanes.mjs). A redraw also gives `note` for the
// step's own agent, `skip` (folders it must not bring back over the helpers' work) and, on a node, `bring` (the folders its helper
// brings back first on another machine).
export function planFan(name, { outputs, sentBack } = {}) {
  if (!Object.hasOwn(PLANS, name)) throw new Error(`unknown helper plan: ${name}`);
  return PLANS[name]({ outputs, sentBack });
}
