// The demo workspace: a made-up board (outcomes, tickets, runs, a question) that screen and motion captures of the real app run
// against, so no capture ever shows a real board. Every name and text here is invented, and the file is public.
//   node scripts/demo.mjs [folder] [--port n] [--web <app folder>]
// makes the folder (a new temporary one when none is named; a named one must be empty or absent), seeds it and serves the engine
// on it. The engine starts no work: the running builds hold their claim, the rest is done or waits for an answer, and the agent
// is a command that does nothing, so a capture shows the same board each time and nothing costs money.
import { cpSync, mkdtempSync, readdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DEMO_TOKEN = 'demo';
const REPO = 'storefront';
const HOUR = 3_600_000, MIN = 60_000;
const HELD = 10 * 365 * 24 * HOUR; // a running build's claim: far past any capture, so the engine never takes it over

export function demoConfig(template, { dir, port = 7499, web = null }) {
  return {
    ...template, port, web, paused: false,
    lanes: [{ id: 'main', catchAll: true, slots: 2 }],
    adapters: {
      ...template.adapters,
      tracker: { kind: 'local' },
      repos: { [REPO]: { path: dir, github: 'example-shop/storefront' } },
      github: { repo: 'example-shop/storefront' },
      agent: { preset: 'demo', cmd: 'false', output: 'text' }, // never a real agent: a capture must cost nothing
    },
    update: { auto: false }, strays: { everyHours: 500 }, // no update and no stray sweep during a capture
  };
}

const goal = (title, lines) => `${title}\n\nDone when:\n${lines.map(l => `- [ ] ${l}`).join('\n')}`;
const BUILD = ['make', 'check', 'push', 'pr', 'arm', 'merged', 'report'];

// The board. Times are set back from `now`, so the app reads "2 hours ago" and not "just now".
export function seed(db, clock) {
  const at = ms => { clock.t = ms; };
  const t0 = clock.t;
  let pr = 140;
  const outcome = (id, title, lines, extra = {}) => db.upsertTicket({ id, source: 'local', job: 'review', repo: REPO, title, body: goal(title, lines), ...extra });
  const child = (id, parent, title, line, body, extra = {}) => db.upsertTicket({ id, source: 'local', job: 'build', repo: REPO, parent, outcome: parent, title, line, body, ...extra });
  const run = (id, ticket, job, { cost, tokens, model = 'claude-sonnet-5-5' }) => {
    db.startRun({ id, ticket, job, lane: 'main', owner: 'demo', ttl: HELD });
    db.noteRun(id, { model, cost, tokens });
  };
  const built = (id, ticket, { started, minutes, cost, tokens }) => {
    at(started); run(id, ticket, 'build', { cost, tokens });
    BUILD.forEach((s, i) => { at(started + (i + 1) * (minutes / BUILD.length) * MIN); db.setStep(id, s, 'done', s === 'pr' ? { pr: ++pr } : null); });
    db.setPr(id, pr);
    db.moveRun(id, ['running'], 'done');
  };
  const working = (id, ticket, { started, done, now, act, cost, tokens }) => {
    at(started); run(id, ticket, 'build', { cost, tokens });
    done.forEach((s, i) => { at(started + (i + 1) * 9 * MIN); db.setStep(id, s, 'done', null); });
    at(started + (done.length + 1) * 9 * MIN); db.setStep(id, now, 'running', null);
    db.noteAct(id, act);
  };
  const reviewed = (id, ticket, { started, verdicts }) => {
    at(started); run(id, ticket, 'review', { cost: 0.42, tokens: 61_000 });
    for (const s of ['children', 'filing', 'review', 'apply']) { at(clock.t + 2 * MIN); db.setStep(id, s, 'done', null); }
    db.judgeLines(ticket, id, verdicts);
    db.moveRun(id, ['running'], 'done', { reason: 'keep_open' });
  };

  // 1. Done: the checkout page is fast. Three builds merged, every line met, the outcome closed.
  at(t0 - 70 * HOUR);
  outcome('G-1', 'Make the checkout page load in under one second', [
    'The checkout page loads in under one second on a mid-range phone',
    'No checkout step shows a layout shift',
    'The payment form keeps working with the card reader',
  ]);
  child('G-1-1', 'G-1', 'Load the payment widget only when the shopper reaches payment', 1, 'Defer the payment script until the payment step opens.');
  child('G-1-2', 'G-1', 'Reserve space for the order summary so it does not jump', 2, 'Give the summary panel a fixed height while prices load.');
  child('G-1-3', 'G-1', 'Serve product images at the size the page shows them', 1, 'Add width hints and a smaller default image.');
  built('R-1', 'G-1-1', { started: t0 - 68 * HOUR, minutes: 42, cost: 2.84, tokens: 412_000 });
  built('R-2', 'G-1-2', { started: t0 - 66 * HOUR, minutes: 31, cost: 1.97, tokens: 288_000 });
  built('R-3', 'G-1-3', { started: t0 - 63 * HOUR, minutes: 27, cost: 1.52, tokens: 231_000 });
  at(t0 - 61 * HOUR); run('R-4', 'G-1', 'review', { cost: 0.51, tokens: 74_000 });
  for (const s of ['children', 'filing', 'review', 'apply']) { at(clock.t + 2 * MIN); db.setStep('R-4', s, 'done', null); }
  db.judgeLines('G-1', 'R-4', [
    { line: 1, state: 'met', value: '0.8 s', evidence: 'Median load of 20 runs on a throttled phone profile', method: 'page timing' },
    { line: 2, state: 'met', value: '0', evidence: 'Layout shift score 0.00 on every checkout step', method: 'page timing' },
    { line: 3, state: 'met', value: 'passed', evidence: 'The card reader test suite passed on the merged build', method: 'test run' },
  ]);
  db.moveRun('R-4', ['running'], 'done');
  db.setIntent('G-1', 'closed');

  // 2. Running: dark mode. One build merged, one at its checks, one waits for the owner to pick a colour.
  at(t0 - 9 * HOUR);
  outcome('G-2', 'Add a dark mode', [
    'Every page reads well in dark mode',
    'The shop follows the phone setting by default',
    'A shopper can switch the mode from the menu',
  ]);
  child('G-2-1', 'G-2', 'Follow the system colour setting on first visit', 2, 'Read the system setting and apply the matching theme.');
  child('G-2-2', 'G-2', 'Move every page colour to theme tokens', 1, 'Replace fixed colours with tokens that change with the theme.');
  child('G-2-3', 'G-2', 'Add a light and dark switch to the menu', 3, 'A switch in the account menu that keeps the choice.');
  built('R-5', 'G-2-1', { started: t0 - 8 * HOUR, minutes: 36, cost: 2.11, tokens: 305_000 });
  reviewed('R-6', 'G-2', { started: t0 - 7 * HOUR, verdicts: [
    { line: 1, state: 'not met', value: '14 of 22 pages', evidence: 'Eight pages still use fixed colours' },
    { line: 2, state: 'met', value: 'yes', evidence: 'A new visit on a dark phone opens in dark mode' },
    { line: 3, state: 'not met', value: 'no switch', evidence: 'The menu has no switch yet' },
  ] });
  working('R-7', 'G-2-2', { started: t0 - 50 * MIN, done: ['make'], now: 'check', act: 'Running the page tests', cost: 1.38, tokens: 196_000 });
  at(t0 - 40 * MIN); run('R-8', 'G-2-3', 'build', { cost: 0.74, tokens: 102_000 });
  db.setStep('R-8', 'make', 'waiting', { until: { kind: 'question', ticket: 'G-2-3', round: 1 } });
  db.moveRun('R-8', ['running'], 'waiting');
  db.addEntry({ ticket: 'G-2-3', kind: 'question', round: 1, body: {
    text: 'Which accent colour should the dark mode use for buttons?',
    choices: [
      { label: 'Keep the brand green', description: 'Buttons look the same in both modes. Contrast is 4.6 to 1, just above the reading limit.' },
      { label: 'A lighter green', description: 'Contrast rises to 7.2 to 1. Buttons look a little different from the light mode.' },
    ],
    suggestion: 'A lighter green', class: 'brand',
    evidence: 'The brand green on the dark background is close to the contrast limit on small text.',
  } });

  // 3. Running: saved carts. Two builds merged, the third is waiting for its pull request checks.
  at(t0 - 30 * HOUR);
  outcome('G-3', 'Let shoppers save a cart for later', [
    'A signed-in shopper finds a saved cart on any device',
    'A saved cart keeps its items for 30 days',
  ]);
  child('G-3-1', 'G-3', 'Store saved carts with the shopper account', 1, 'A table for saved carts, read on sign-in.');
  child('G-3-2', 'G-3', 'Add a "Save for later" button to the cart', 1, 'The button moves the cart to the saved list.');
  child('G-3-3', 'G-3', 'Clear saved carts after 30 days', 2, 'A nightly job removes carts older than 30 days.');
  built('R-9', 'G-3-1', { started: t0 - 28 * HOUR, minutes: 48, cost: 3.06, tokens: 447_000 });
  built('R-10', 'G-3-2', { started: t0 - 26 * HOUR, minutes: 33, cost: 2.02, tokens: 279_000 });
  reviewed('R-11', 'G-3', { started: t0 - 25 * HOUR, verdicts: [
    { line: 1, state: 'met', value: 'yes', evidence: 'A cart saved on a laptop opened on a phone after sign-in' },
    { line: 2, state: 'not met', value: 'no', evidence: 'Nothing removes old saved carts yet' },
  ] });
  working('R-12', 'G-3-3', { started: t0 - 35 * MIN, done: ['make', 'check', 'push'], now: 'pr', act: 'Opening the pull request', cost: 1.12, tokens: 158_000 });

  // 4. New: receipts. Its review asks the owner which mail service to pay for before it files any work.
  at(t0 - 20 * MIN);
  outcome('G-4', 'Email a receipt after each order', [
    'Every paid order sends a receipt within one minute',
    'A receipt lists the items, the total and the delivery date',
  ]);
  run('R-13', 'G-4', 'review', { cost: 0.33, tokens: 48_000 });
  for (const s of ['children', 'filing']) { at(clock.t + MIN); db.setStep('R-13', s, 'done', null); }
  db.setStep('R-13', 'review', 'waiting', { until: { kind: 'question', ticket: 'G-4', round: 1 } });
  db.moveRun('R-13', ['running'], 'waiting');
  db.addEntry({ ticket: 'G-4', kind: 'question', round: 1, body: {
    text: 'Which mail service should send the receipts?',
    choices: [
      { label: 'Use the free tier of the current mail service', description: 'No new cost. It sends up to 3,000 mails a month, about the order count of the last month.' },
      { label: 'Move to a paid plan', description: 'About 20 dollars a month for 50,000 mails, with delivery reports.' },
    ],
    suggestion: 'Use the free tier of the current mail service', class: 'money',
    evidence: 'The shop had 2,640 orders last month.',
  } });
  at(t0);
}

async function main() {
  const { values: o, positionals: [where] } = parseArgs({ allowPositionals: true, options: { port: { type: 'string', default: '7499' }, web: { type: 'string' } } });
  const dir = where ? resolve(where) : mkdtempSync(join(tmpdir(), 'of-demo-'));
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty: name a new or empty folder`);
  cpSync(join(root, 'template'), dir, { recursive: true });
  const file = join(dir, 'outcome-factory.json');
  const cfg = demoConfig(JSON.parse(readFileSync(file, 'utf8')), { dir, port: Number(o.port), web: o.web ? resolve(o.web) : null });
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
  const clock = { t: Date.now() };
  const db = open(join(dir, cfg.db), { now: () => clock.t });
  try { seed(db, clock); } finally { db.close(); }
  console.log(`demo workspace in ${dir}; the API token is "${DEMO_TOKEN}"`);
  // Its own home: the claim and lock stay in the folder, so the demo runs beside a real engine and never stands in for it.
  const env = { ...process.env, OF_HOME: dir, OF_TOKEN: DEMO_TOKEN, OF_UPDATE_AUTO: '0' };
  const child = spawn(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'serve', '--config', file], { cwd: dir, env, stdio: 'inherit' });
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
  child.on('exit', code => process.exit(code ?? 0));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
