// A build that changes something the owner sees shows it: a done carries screenshots of the built app in `images`, and, when the
// outcome has an approved mock, a `mock` line for each difference from it (or "matches"). The build says so with "seen": true, or
// its diff touches the repository's web, site or app files (SCREEN below). A done without them goes back once with the
// reason; then the run ends blocked. The images go on the pull request and the ticket, never into the repository.
import { pictured, unpictured } from './pictures.mjs';

// A screen is a page, a view or a style of the web site, the web app or the Mac app. A markup or style file is always one. In the
// app, a test, a doc, a model and a logic file named below draw nothing.
const MARKUP = /\.(html?|css|scss|jsx|tsx|vue|svelte|xib|storyboard)$/i;
const APP = /(^|\/)(site|web|mac|app|ui|pages|components|views|screens)\/|\.swift$/i;
const DRAWS_NOTHING = /(^|\/)(tests?|docs|model|models)\/|\.test\.[cm]?[jt]s$|\.md$|(^|\/)(core|logic|runtime|monitor|update|updater|permissions|metrics|usage|telemetry)\.(swift|[cm]?[jt]s)$/i;
export const SCREEN = { test: path => MARKUP.test(path) || (APP.test(path) && !DRAWS_NOTHING.test(path)) };

// Is the build's change one the owner sees? `files`: the paths its branch changes (null when they cannot be read).
export const seenChange = (out, files) => out?.seen === true || (Array.isArray(files) && files.some(f => SCREEN.test(f)));

// The outcome has an approved mock when the ticket, or an outcome above it, has a line "Mock: <where it is>".
const MOCK = /^\s*(?:[-*]\s*)?\**Mock\**:\s*\S/im;
export function hasMock(db, ticket) {
  for (let t = ticket, n = 0; t && n < 10; t = t.parent ? db.ticket(t.parent) : null, n++) if (MOCK.test(String(t.body ?? ''))) return true;
  return false;
}

// The build's screenshots kept (the audit's picture check: a seen thing with no picture is unpictured), and what it lacks.
export function seenFaults(db, dir, out, mock) {
  const shown = pictured(db, dir, { visible: true, images: Array.isArray(out?.images) ? out.images : [] });
  const lacks = [];
  if (unpictured([shown]).length) lacks.push('images');
  if (mock && !(Array.isArray(out?.mock) && out.mock.some(l => String(l).trim()))) lacks.push('mock');
  const screens = (shown.images ?? []).map((s, i) => ({ label: s.label || `Screen ${i + 1}`, hash: s.image, ...(shown.pictures?.[i] ? { name: shown.pictures[i].name, type: shown.pictures[i].type } : {}) }));
  return { lacks, screens };
}

export const SEEN_BACK = lacks => `Your build changes something the owner can see, and your RESULT has no ${lacks.map(l => (l === 'images' ? 'screenshots of the built app ("images")' : 'comparison with the approved mock ("mock")')).join(' and no ')}. ` +
  'Change no code. ' +
  (lacks.includes('images') ? 'Run the built app, take a screenshot of each screen your change touches with a headless browser, save each in your worktree and do not commit it to your branch. ' : '') +
  'Send the whole RESULT line again with ' +
  [lacks.includes('images') && '"images":[{"label":"<the screen>","image":"<path of the picture in the worktree>","shows":"screen"}]',
    lacks.includes('mock') && '"mock": one line for each difference from the approved mock, or ["matches"]'].filter(Boolean).join(' and ') + '.';

// The lines a pull request body shows the screenshots with: each as a picture when the tracker gave it an address, else by name.
export const screenLines = screens => screens.length ? ['Screens:', ...screens.map(s => (s.url ? `![${s.label}](${s.url})` : `- ${s.label}${s.name ? ` (${s.name})` : ''}`))] : [];
export const mockLines = mock => (Array.isArray(mock) && mock.length ? ['Mock:', ...mock.map(l => `- ${String(l).replace(/\s+/g, ' ').trim()}`)] : []);
