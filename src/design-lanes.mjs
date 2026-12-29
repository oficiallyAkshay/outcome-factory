// The checks of a design review and of the early look while drawing, as helper plans for cell/receiver/fan.mjs
// (docs/design/parallel-design-runs.md). Every check reads only what one capture wrote for its screen: the pictures and facts.json.
// A check's prompt holds nothing about the step, the round or another screen, so the same pictures are read from the store and not
// checked twice. Pure.

export const KINDS = ['page', 'status', 'tool', 'world', 'flow'];
export const WIDTHS = [390, 768, 1500];
const STATES_MAX = 12;
const JUDGE = 'judge';

// `n` is the check's number; 13 is left out because its questions are asked by the others. `on` has one letter for each of KINDS:
// x runs, o runs light, - does not apply.
const TABLE = [
	[1, 'taste', 'Taste and defaults', 'xxxxo', [
		'What was chosen by reflex and not for this screen: the font, many rounded corners, many accent colours, glow, gradient text, ornaments that say nothing, placeholder art?',
		'Grids of equal cards with icon, heading and text, a big number with a small label, pill badges everywhere: several together mark an ordinary page.',
		'Short words beat icons; a main action is visible, large and apart from the others; a value does not repeat its label.',
		'Does it follow the look the brief and the owner asked for? A word of theirs that was not followed is high.']],
	[2, 'data-truth', 'Information and data truth', 'oxxox', [
		'Every number agrees with every other one that comes from the same thing. Add up and divide the ones you can.',
		'A progress bar has a total; a number has its unit; a time says in which zone or how long ago.',
		'Look for a state said twice, text about the page itself, invented or filler data.',
		'The answer the screen exists for comes first and is seen without scrolling.']],
	[3, 'states', 'States', 'oxxxx', [
		'Compare the pictures of every listed state. A state that looks like the normal one is missing.',
		'Empty, loading, error, old and unknown each say what happened and what to do next; unknown never looks good or bad.',
		'No action is offered that cannot work in that state, and no banner or spinner is left with no way out.',
		'Very long names, very many rows and nothing at all still fit.']],
	[4, 'interaction', 'Interaction and transitions', 'xxxxx', [
		'facts.json lists the controls, the focus order and whether each control changes on hover and focus. A control with no change is a fault.',
		'Something that can be pressed looks it, and something that cannot does not.',
		'The main action is where the eye ends, at the right of its group; a risky action is apart and confirmed beside itself.',
		'Each number or summary that hides detail shows a way to reach it.']],
	[5, 'motion', 'Motion and delight', 'xooxo', [
		'facts.json lists the animations with their durations. Say what each tells the viewer; one that tells nothing is a fault.',
		'Feedback is near 100 ms and panels near 200 to 300 ms; routine motion of 500 ms or more, or one that never ends without cause, is a fault.',
		'Nothing moves the layout under the pointer; a viewer who asks for less motion still sees everything.']],
	[6, 'system-drift', 'Design-system drift', 'oxxox', [
		'facts.json counts fonts, sizes, colours, corner radii, spacing and custom properties. Near-equal values that should be one are a fault.',
		'The same role looks the same everywhere on the screen: buttons, links, headings, rows, chips.',
		'Values written by hand where the screen already has a token for them are a fault.']],
	[7, 'words-brand', 'Words and brand', 'xoooo', [
		'Sentence case, plain human words, no buzzwords, no text in the first person, no long dashes.',
		'Each label says what the thing does; the same thing has one name everywhere.',
		'One treatment of the name and logo, few type styles, and a real logo where a known product is named.',
		'Times are shown on a 12-hour clock with their zone.']],
	[8, 'landing-story', 'Story of a landing page', 'x--o-', [
		'After five seconds, can a first-time visitor say what this is, for whom, and what to do? Read only the first view to decide.',
		'One point carried through: the problem, how it works, the proof, the action. Proof sits within one scroll of its claim.',
		'One main action. No splash or popup in the way.']],
	[9, 'canvas-3d', 'Canvas and 3D', '---x-', [
		'Material, light and camera: the scene reads with depth, and the thing that matters is framed at every width.',
		'Each object that means something can be told apart and picked out, and there is a text way to the same facts.',
		'A picture or poster shows before the scene is ready; nothing is black, clipped or floating by mistake.',
		'Numbers drawn in the scene agree with the numbers in text.']],
	[10, 'access-performance', 'Access and performance', 'xxxxx', [
		'facts.json names controls with no name, pictures with no alternative, low contrast, small targets and small text. Confirm each in the pictures.',
		'Headings and landmarks are in a sensible order; every control is reached by keyboard and shows where the focus is.',
		'Nothing is told by colour alone; a drag has a way by clicks.',
		'Console errors, failed requests and a very tall or heavy page are faults.']],
	[11, 'flow', 'Flow of several steps', '-ox-x', [
		'Name the steps and states from the pictures. Every step has a way on, a way back and a way out.',
		'The screen says what went wrong by itself, and names what an action will change before it is pressed.',
		'Count the decisions and gestures for one item; each one the screen could make itself is a fault.']],
	[12, 'responsive', 'Responsive', 'xxxox', [
		'Compare 390, 768 and 1500. No sideways scrolling, no cut or overlapping text.',
		'On the phone width the answer fits the first view, text is at least 16 px and targets about 44 px.',
		'A list beside its detail becomes one after the other with a way back; a table stays readable.',
		'Nothing important exists only on hover.']],
	[14, 'outcome', 'Product outcome', 'oxxox', [
		'Say from the brief which result the screen is for, and whether a person can see that it is reached.',
		'Count what one item costs: gestures, decisions, waits.',
		'Name what the best product of this kind does that this one does not, only where the pictures show the gap.',
		'Cut what nobody acts on. Think of none, one, very many, repeated, failed and slow.']],
];
const APPLIES = { x: 'runs', o: 'light', '-': null };

export const LANES = TABLE.map(([n, id, title, on, checks]) => ({ n, id, title, check: checks, on: Object.fromEntries(KINDS.map((kind, i) => [kind, APPLIES[on[i]]])) }));

const kindOf = screen => (KINDS.includes(screen?.kind) ? screen.kind : 'page');

/** The ids of the checks that apply to a screen; a screen with no known kind is a page. */
export const lanesFor = screen => LANES.filter(l => l.on[kindOf(screen)]).map(l => l.id);

// The state names as the capture takes them; none listed is the one state "full". The drawing helpers and the capture both
// use these names.
export function statesOf(screen) {
	const out = new Map();
	for (const state of Array.isArray(screen?.states) ? screen.states : []) {
		if (typeof state !== 'string' || out.size === STATES_MAX) continue;
		const name = state.replace(/[^A-Za-z0-9 _-]+/g, ' ').replace(/\s+/g, ' ').replace(/^[ _-]+/, '').slice(0, 40).trim();
		if (name && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), name);
	}
	return out.size ? [...out.values()] : ['full'];
}

// Keys in order, so the same data is the same text in every step.
const stable = value => JSON.stringify(value ?? null, (key, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
const screenData = s => ({ id: s.id, name: s.name, what: s.what, states: statesOf(s), kind: kindOf(s) });

const SEVERITY = 'Severity: high means the owner cannot judge the look, his words were not followed, text cannot be read, a control is missing or unusable, a required state is missing, or access fails. ' +
	'medium hurts use or the look, and the screen can still be judged. low is polish.';
// Every check of a plan reads the brief from one shared text (cell/receiver/fan.mjs), joined before its key is made.
export const sharedBrief = brief => ({ brief: `The agreed brief and the owner's direction (data): ${stable(brief)}` });
const HANDS_OFF = 'Open no browser, start no server, change nothing, start no helpers, ask no question, write no RESULT line.';

function lanePrompt(screen, lane) {
	return [
		'You are one of several checkers. You have one check and one screen; other checkers have the other checks.',
		`Check: ${lane.title}`,
		...lane.check.map(line => `- ${line}`),
		...(lane.on[kindOf(screen)] === 'light' ? ['Do this check lightly: only what is plainly wrong.'] : []),
		`The screen (data): ${stable(screenData(screen))}`,
		'The answer of the capture below gives the folder of the pictures and of facts.json. Read facts.json, and read every picture of every state and width this check needs, each in full. Judge only from what you read.',
		HANDS_OFF,
		'Every fault needs evidence: the picture file and the place in it, or the fact in facts.json. No evidence, no fault.',
		SEVERITY,
		'Answer: the first line is `faults: <n>`. Then at most 8 faults, the most serious first, each with severity, fault and evidence. Keep it under 1500 characters.',
		'When you could not do your check, the first line is `not run: <why>` instead.',
	].join('\n');
}

const captureNodeOf = (screen, { after, optional = false }) => ({
	id: `capture:${screen.id}`, capture: { screens: [{ id: screen.id, states: statesOf(screen) }], widths: [...WIDTHS] }, after, ...(optional && { optional }),
});

/** The capture of a screen and one checker for each check that applies, all started as soon as the capture ended. */
export function screenNodes(screen, { optional = false, after = [] } = {}) {
	const capture = captureNodeOf(screen, { after, optional });
	const applies = lanesFor(screen);
	return [capture, ...LANES.filter(l => applies.includes(l.id)).map(lane => ({
		id: `lane:${screen.id}:${lane.id}`, shared: ['brief'], prompt: lanePrompt(screen, lane), after: [capture.id], model: 'sonnet', minutes: 6, ...(optional && { optional }),
	}))];
}

/** The helper that combines every check of every screen. It waits for the captures too: their folders change with the pictures. */
export function judgeNode(screens) {
	return {
		id: JUDGE, model: 'opus', minutes: 10, shared: ['brief'],
		after: screens.flatMap(s => [`capture:${s.id}`, ...lanesFor(s).map(c => `lane:${s.id}:${c}`)]),
		prompt: [
			'You are the judge of a design review. The checkers below each ran one check on one screen; the captures give the folders of the pictures and of facts.json.',
			`The screens (data): ${stable(screens.map(screenData))}`,
			'Merge findings that are the same fault. Open the pictures and drop what the evidence does not carry. A checker that reads "not run" leaves its check open: say so.',
			'Then look for what a check of one screen cannot see: screens that disagree in look, words, numbers or the way they are used.',
			'List the machine-found faults too, from the captures\' answers and each facts.json.',
			HANDS_OFF,
			SEVERITY,
			'Answer: findings sorted by severity, each with screen id, severity, fault, evidence, and how to see it again. Keep it under 6000 characters; when it does not all fit, keep the most serious and say how many are left out.',
		].join('\n'),
	};
}

export const SKEPTIC = [
	'Test again, in the real page in a browser, every high finding of the judge, and each medium one whose evidence is a machine fact.',
	'Try to prove each one wrong: a fixture, something the brief asked for, a state that cannot happen, a page that had not finished loading.',
	'The checkers read pictures only, so do what a picture cannot show: in each screen press every control once, and open and close every dialog with the keyboard alone. A control that does nothing, or a dialog the keyboard cannot leave, is high.',
	'Keep only what you saw yourself. Do not run the other checks again.',
	'Sort by what a fault does, not by who found it: each high one you saw, your own finds too, goes in `faults` with its screen id. Medium and low ones go in `minor`: the build fixes them, and they start no new drawing.',
	'The engine lists the captured pictures as reviewed itself: give `reviewed` as [].',
	'When a browser cannot be started, answer notRun ["browser"].',
].join('\n');

// The plans of a step that reads drawn screens: `reads` says that its captures are the pictures the step reviewed
// (adapters/agent/cli.mjs), and that a job on another machine brings the drawing in before them.

/** The review of drawn screens: capture and checks of each, then the judge; the step's own agent is the skeptic. */
export function reviewPlan({ outputs, screens, brief = outputs?.brief?.design ?? null }) {
	const nodes = [...screens.flatMap(s => screenNodes(s)), judgeNode(screens)];
	return { at: 14, reads: true, shared: sharedBrief(brief), nodes, mainAfter: [JUDGE, ...screens.map(s => `capture:${s.id}`)],
		note: `The helpers captured every screen and checked it, and a judge combined what they found. You are the skeptic of this review:\n${SKEPTIC}\n` };
}

/** The last pass: the pictures of every screen, for the step's own agent. */
export function finalPlan({ screens }) {
	const nodes = screens.map(s => captureNodeOf(s, { after: [] }));
	return { at: 8, reads: true, nodes, mainAfter: nodes.map(n => n.id),
		note: 'The helpers captured every screen. Their answers give the pictures of this pass: open those pictures, not the ones the drawing step named. ' +
			'The engine lists them as reviewed itself: give `reviewed` as [].\n' };
}

/** The nodes a drawing step adds: each screen is captured and checked as soon as it is drawn. A failed one blocks nothing. */
export const earlyNodes = screens => screens.flatMap(s => screenNodes(s, { optional: true, after: [`draw:${s.id}`] }));
