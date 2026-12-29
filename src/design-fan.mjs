// The helper plans of agent steps (a runbook step's `fan`): what each helper is told, its model, its time and the folder it keeps.
// The engine and the job service start them in code (cell/receiver/fan.mjs, docs/design/parallel-design-runs.md). Pure.
const SCREEN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SCREENS_MAX = 40;
const DIR = '.report/design';
const SHARED = `${DIR}/shared`;

const text = v => typeof v === 'string' && v.trim().length > 0;

// The screens the brief listed that a helper can own, each id once. `shared` is the folder of the shared style, so no screen takes it.
export function screensOf(outputs) {
  const list = outputs?.brief?.design?.screens, seen = new Set(['shared']), out = [];
  for (const s of Array.isArray(list) ? list : []) {
    if (out.length === SCREENS_MAX) break;
    if (!s || typeof s.id !== 'string' || !SCREEN_ID.test(s.id) || seen.has(s.id) || !text(s.name) || !text(s.what)) continue;
    seen.add(s.id);
    out.push({ id: s.id, name: s.name, what: s.what, states: (Array.isArray(s.states) ? s.states : []).filter(text) });
  }
  return out;
}

const agreed = outputs => `The agreed design of the brief (data):\n${JSON.stringify({ result: outputs.brief.result, design: outputs.brief.design })}\n`;
const RULES = 'Commit nothing, push nothing and start no helpers. Do not ask a question. Write no RESULT line.';

function draw({ outputs }) {
  const screens = screensOf(outputs);
  if (screens.length < 2) return null; // one screen is drawn by the step's own agent, as before
  const style = {
    id: 'style', model: 'sonnet', minutes: 10, after: [], keeps: [SHARED],
    task: `Your task: write the shared style that every screen uses, from the direction of the brief: the tokens and the shared components. ` +
      `Put it in ${SHARED}/: one stylesheet and, when needed, one file of shared parts. Draw no screen.\nThe screens: ${screens.map(s => `${s.name} (${s.id})`).join(', ')}.\n` +
      `${agreed(outputs)}${RULES} End with a list of the files and of the class and token names.`,
  };
  return { nodes: [style, ...screens.map(s => ({
    id: `draw:${s.id}`, model: 'sonnet', minutes: 20, after: ['style'], keeps: [`${DIR}/${s.id}`],
    task: `Your task: draw one screen.\nScreen: ${s.name} (${s.id}). What it must show and do: ${s.what}\nStates: ${s.states.join(', ') || 'the usual one'}.\n` +
      `Other helpers draw these screens now: ${screens.filter(o => o !== s).map(o => o.name).join(', ')}. Write only in ${DIR}/${s.id}/. Never edit ${SHARED}/ or another screen. When the shared style lacks something, say so in your answer.\n` +
      `Draw the whole page of your screen as ${DIR}/${s.id}/index.html. It uses the files in ../shared/ and shows a state from its address (?state=<name>). ` +
      `Take a picture of each state at desktop width (1500) and at phone width (390) into the same folder.\n` +
      `${agreed(outputs)}${RULES} End with a short list of the files and of any open problem.`,
  }))] };
}

const PLANS = { 'design.draw': draw };

// { nodes: [{ id, task, model, minutes, after, keeps }] }, or null when the step needs no helpers.
export function planFan(name, { outputs } = {}) {
  if (!Object.hasOwn(PLANS, name)) throw new Error(`unknown helper plan: ${name}`);
  return PLANS[name]({ outputs });
}
