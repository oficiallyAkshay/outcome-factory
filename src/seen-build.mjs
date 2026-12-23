// A build that changes something the owner sees shows it: a done carries screenshots of the built app in `images`, and, when the
// outcome has an approved mock, a `mock` line for each difference from it (or "matches"). The build says so with "seen": true, or
// its diff touches the repository's web, site or app files that draw (seenFiles below). A done without them goes back once with
// the reason and the files that made it ask; then the run ends blocked. The images go on the pull request and the ticket, never into the repository.
import { pictured, unpictured } from './pictures.mjs';

// A screen is a page, a view or a style of the web site, the web app or the Mac app. A markup or style file is always one. In the
// app, a test, a doc, a model and a logic file named below draw nothing. A Swift file draws only when it holds a view or a window
// (DRAWS), or sits in a folder of views: a tool or a data reader written in Swift draws nothing (OSS-3991 was asked for pictures
// of a comparison of two data readers, 2026-12-22).
const MARKUP = /\.(html?|css|scss|jsx|tsx|vue|svelte|xib|storyboard)$/i;
const APP = /(^|\/)(site|web|mac|app|ui|pages|components|views|screens)\/|\.swift$/i;
const DRAWS_NOTHING = /(^|\/)(tests?|docs|model|models)\/|\.test\.[cm]?[jt]s$|\.md$|(^|\/)(core|logic|runtime|monitor|update|updater|permissions|metrics|usage|telemetry)\.(swift|[cm]?[jt]s)$/i;
const VIEWS = /(^|\/)(ui|pages|components|views?|screens|windows?)\//i;
const DRAWS = /:\s*(?:[\w.]+\s*,\s*)*(?:some\s+)?View\b|\bsome\s+(?:View|Scene)\b|\b(?:NS|UI)(?:View|Window|Panel|ViewController|WindowController|HostingView|HostingController|StatusItem|Menu)\b|\b(?:MenuBarExtra|WindowGroup)\b/;
export const SCREEN = { test: path => MARKUP.test(path) || (APP.test(path) && !DRAWS_NOTHING.test(path)) };

// The changed files that make the build show its screens. `draws`: a markup or style file, a file in a folder of views, and a
// Swift file whose text holds a view or a window. `maybe`: another app file, and a Swift file whose text cannot be read; the
// build may answer for those that nothing seen changes. `read(path)`: the file's text on the branch, or null.
export function seenFiles(files, read = () => null) {
  const draws = [], maybe = [];
  for (const f of Array.isArray(files) ? files : []) {
    if (!SCREEN.test(f)) continue;
    if (MARKUP.test(f) || VIEWS.test(f)) draws.push(f);
    else if (!/\.swift$/i.test(f)) maybe.push(f);
    else { const text = read(f); (text == null ? maybe : DRAWS.test(text) ? draws : null)?.push(f); }
  }
  return { draws, maybe };
}

// Does the build show its screens, and which files make it ask? `files`: the paths its branch changes (null when they cannot be
// read). A build that says "seen": true always shows them. "seen": false with a line of reason in "seenWhy" is taken when no
// changed file draws, and the reason is kept on the ticket (`why`); it is refused when one draws.
// A decline taken names the files it answers for (`files`).
const whyOf = out => (out?.seen === false ? String(out.seenWhy ?? '').replace(/\s+/g, ' ').trim() : '');
export function seenAsk(out, files, read) {
  const { draws, maybe } = seenFiles(files, read), why = whyOf(out);
  if (out?.seen === true) return { ask: true, files: [...draws, ...maybe] };
  if (draws.length) return { ask: true, files: draws, refused: out?.seen === false };
  if (maybe.length && !why) return { ask: true, files: maybe, mayDecline: true };
  return { ask: false, why: maybe.length ? why : '', ...(maybe.length && why ? { files: maybe } : {}) };
}
export const seenChange = (out, files, read) => seenAsk(out, files, read).ask;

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

export const SEEN_BACK = (lacks, { files = [], refused, mayDecline } = {}) => `Your build changes something the owner can see, and your RESULT has no ${lacks.map(l => (l === 'images' ? 'screenshots of the built app ("images")' : 'comparison with the approved mock ("mock")')).join(' and no ')}. ` +
  (files.length ? `These changed files made the engine ask: ${files.join(', ')}. ` : '') +
  (refused ? '"seen": false is refused: these files draw a view or a window. ' : '') +
  'Change no code. ' +
  (mayDecline ? 'If none of these files changes anything the owner sees, send the whole RESULT line again with "seen": false and "seenWhy": one line on why, in place of the screenshots. ' : '') +
  (lacks.includes('images') ? 'Run the built app, take a screenshot of each screen your change touches with a headless browser, save each in your worktree and do not commit it to your branch. ' : '') +
  'Send the whole RESULT line again with ' +
  [lacks.includes('images') && '"images":[{"label":"<the screen>","image":"<path of the picture in the worktree>","shows":"screen"}]',
    lacks.includes('mock') && '"mock": one line for each difference from the approved mock, or ["matches"]'].filter(Boolean).join(' and ') + '.';

// The lines a pull request body shows the screenshots with: each as a picture when the tracker gave it an address, else by name.
export const screenLines = screens => screens.length ? ['Screens:', ...screens.map(s => (s.url ? `![${s.label}](${s.url})` : `- ${s.label}${s.name ? ` (${s.name})` : ''}`))] : [];
export const mockLines = mock => (Array.isArray(mock) && mock.length ? ['Mock:', ...mock.map(l => `- ${String(l).replace(/\s+/g, ' ').trim()}`)] : []);
