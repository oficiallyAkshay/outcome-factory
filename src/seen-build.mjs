// A build that changes something the owner sees shows it: a done carries screenshots of the built app in `images`, and, when the
// outcome has an approved mock, a `mock` line for each difference from it (or "matches"). The build says so with "seen": true, or
// its diff touches the repository's web, site or app files that draw (seenFiles below). A done without them goes back once with
// the reason and the files that made it ask; then the run ends blocked. The images go on the pull request and the ticket, never into the repository.
import { pictured, unpictured } from './pictures.mjs';
import { inRunFolder } from './documents.mjs';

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

// The declaration headers around each line of a Swift text: a stack of the lines that opened a brace, read with comments and
// strings left out. A line inside a view is in a header that holds one (DRAWS); a line outside any view is not.
function headersAt(text, wanted) {
  const stack = [], found = new Map();
  String(text).split('\n').forEach((raw, i) => {
    const code = raw.replace(/\/\/.*$/, '').replace(/"(?:[^"\\]|\\.)*"/g, '""');
    const at = [...stack];
    if (wanted.has(i + 1)) found.set(i + 1, [...at, code]);
    for (const ch of code) { if (ch === '{') stack.push(code); else if (ch === '}') stack.pop(); }
  });
  return found;
}
// Does a changed line of the Swift text sit in a view, a window or a menu (or is such a declaration itself)?
const linesDraw = (text, lines) => { const w = new Set(lines); for (const hs of headersAt(text, w).values()) if (hs.some(h => DRAWS.test(h))) return true; return false; };

// The changed files that make the build show its screens. `draws`: a markup or style file, a file in a folder of views, and a
// Swift file whose changed lines are in a view or a window (its whole text when the changed lines are not known). `maybe`: another
// app file, a Swift file that holds a view but whose changed lines are outside every view, and a Swift file whose text cannot be
// read; the build may answer for those that nothing seen changes. `read(path)`: the file's text on the branch, or null.
// `lines(path)`: the new line numbers the branch changes in it, or null.
export function seenFiles(files, read = () => null, lines = () => null) {
  const draws = [], maybe = [];
  for (const f of Array.isArray(files) ? files : []) {
    if (inRunFolder(f) || !SCREEN.test(f)) continue; // a run's own notes are no screen, added, changed or deleted
    if (MARKUP.test(f) || VIEWS.test(f)) draws.push(f);
    else if (!/\.swift$/i.test(f)) maybe.push(f);
    else {
      const text = read(f), at = lines(f);
      if (text == null) maybe.push(f);
      else if (!DRAWS.test(text)) continue;
      else if (!Array.isArray(at) || linesDraw(text, at)) draws.push(f);
      else maybe.push(f);
    }
  }
  return { draws, maybe };
}

// The words of a ticket: a link's text stays and its address goes (the tracker makes a link of a ticket id, and the address holds that
// ticket's title); a bare address is no words.
export const wordsOf = text => String(text ?? '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<?\bhttps?:\/\/[^\s>)]+>?/gi, ' ');
// A line of a ticket that must run, build or photograph a Mac app: the Mac app (or its window, menu bar or screen) beside an act word.
// "Shows" and "looks" are no act: a spec or a report may say them of anything, and a build that changes a Swift screen is sent to a
// Mac by its own end check (seenMac, src/end-checks.mjs). A review is never held for its text (burstOk, src/place.mjs).
export const macSeen = text => wordsOf(text).split('\n').some(l => /\bmac(os)? (app|window|menu bar|menu|popover|screen)\b/i.test(l) && /\b(screenshots?|photograph(s|ed)?|pictures? of|launch(es|ed)?|run(s|ning)?|build(s|ing)?|open(s|ed)?)\b/i.test(l));

// The two rules below keep a ticket on the engine machine before any try elsewhere, so they hold only what a ticket tells its build to DO
// there. A line that describes a product (its sign-in, its API, what it stores) holds nothing: that ticket is built on any machine, and one
// that does lack something there comes back with the thing it lacks and is kept here then (adapters/agent/here.mjs). Live, 2026-12-24: 39 of
// 535 open tickets were held by a word alone ("no sign-in needed", "GET /api/tickets gives the date"), with this machine's slots full and
// Railway cells free.
const sentences = text => wordsOf(text).split(/\n|(?<=[.;:!?])\s+/);
const NEGATED = /\b(?:no|not|never|without|nor)\b[^.;]{0,40}\b(?:signed[- ]in|sign-?in|login)\b/i;

// A ticket that checks an app while signed in (a sign-in the owner did once, kept only in the engine machine's browser profile): a
// sentence tells the build to open or check a page or app that is signed in or behind a sign-in, or names the browser it gets for that.
const SIGNED = /\bsigned[- ]in (?:to|as|at|with)\b|\b(?:while|when|once) signed[- ]in\b|\b(?:page|app|screen|browser|site|session)s? signed[- ]in\b|\bsigned-in (?:browser|session|page|app|account)\b|\bbehind a (?:sign-?in|login)\b/i;
const LOOK = /\b(?:open|check|click|reach|visit|test|photograph|screenshot|compare|review|look at|walk through)\b/i;
export const signedInSeen = text => /\bOF_BROWSER_(?:CDP|ERROR)\b/.test(String(text ?? '')) || sentences(text).some(l => SIGNED.test(l) && LOOK.test(l) && !NEGATED.test(l));

// A ticket whose text or proof commands need what only the engine machine holds: the board's own database or settings, the engine's own
// API (its local address), the tracker read through the engine, or a skill or tool installed on that machine only. A sentence that tells
// the build to use one starts here at once, so no remote or burst run is spent to find out (OSS-4347, 2026-12-23: at least 8 steps went
// away, ran for minutes and came back lacking it). Unclear text matches nothing and goes out as before.
const USE = /\b(?:read|query|run|use|post|change|edit|fill|open|look (?:at|in|up)|count|copy)\b/i;
const ENGINE_ONLY = [
  /\b(?:board|engine)(?:'s|s)?\s+(?:own\s+|live\s+)?(?:database|db|settings|api|state)\b/i,
  /\bthe tracker(?:'s)?\s+(?:api|database)\b/i,
  /\b(?:skills?|tools?)\s+(?:that (?:is|are) )?installed (?:on|only on)\s+the engine\b|\binstalled (?:skills?|tools?) (?:of|on) the engine\b/i,
];
// The engine's own address is a bare link, which wordsOf drops, so it is read from the raw text. A route with no address is a part of the
// engine's code, and that code is built anywhere.
const LOCAL_API = /\b(?:localhost|127\.0\.0\.1):\d+\/api\b/i;
export const engineSeen = text => LOCAL_API.test(String(text ?? '')) || sentences(text).some(l => USE.test(l) && ENGINE_ONLY.some(re => re.test(l)));
// One rule for every place that asks: must this ticket's runs stay on the engine machine, before any remote try?
export const engineBound = text => signedInSeen(text) || engineSeen(text);

// Does the build show its screens, and which files make it ask? `files`: the paths its branch changes (null when they cannot be
// read). A build that says "seen": true always shows them. "seen": false with a line of reason in "seenWhy" is taken when no
// changed file draws, and the reason is kept on the ticket (`why`); it is refused when one draws.
// A decline taken names the files it answers for (`files`).
const whyOf = out => (out?.seen === false ? String(out.seenWhy ?? '').replace(/\s+/g, ' ').trim() : '');
export function seenAsk(out, files, read, lines) {
  const { draws, maybe } = seenFiles(files, read, lines), why = whyOf(out);
  if (out?.seen === true) return { ask: true, files: [...draws, ...maybe] };
  if (draws.length) return { ask: true, files: draws, refused: out?.seen === false };
  if (maybe.length && !why) return { ask: true, files: maybe, mayDecline: true };
  return { ask: false, why: maybe.length ? why : '', ...(maybe.length && why ? { files: maybe } : {}) };
}
export const seenChange = (out, files, read, lines) => seenAsk(out, files, read, lines).ask;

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

// The last send-back for pictures: a fresh try of the step that does only this. Past it the run ends as an engine fault, never a question.
export const SEEN_TRIES = 3, SEEN_ERROR = 'the build changes something the owner sees and ended without its pictures after every send-back';
export const SEEN_LAST = (lacks, seen) => `This is a new try with one job. The built page is already in your worktree: open it, take the pictures, change no code. ${SEEN_BACK(lacks, seen)}`;

// The lines a pull request body shows the screenshots with: each as a picture when the tracker gave it an address, else by name.
export const screenLines = screens => screens.length ? ['Screens:', ...screens.map(s => (s.url ? `![${s.label}](${s.url})` : `- ${s.label}${s.name ? ` (${s.name})` : ''}`))] : [];
export const mockLines = mock => (Array.isArray(mock) && mock.length ? ['Mock:', ...mock.map(l => `- ${String(l).replace(/\s+/g, ' ').trim()}`)] : []);

// A build on a Linux cell cannot build or open a Mac app: its step runs again on a Mac, from the commits on its branch.
export const MAC_BACK = (lacks, files = []) => `Your build changes something the owner sees in the Mac app, and your RESULT has no ${lacks.includes('images') ? 'screenshots of the built app ("images")' : 'comparison with the approved mock ("mock")'}. ` +
  'The step ran on a Linux cell, which cannot build or open a Mac app, so it now runs again on a Mac, in a worktree that holds the commits of your branch. ' +
  (files.length ? `These changed files made the engine ask: ${files.join(', ')}. ` : '') +
  'Change no code unless the app does not build. Build and open the Mac app offscreen, take a screenshot of each screen your change touches, and send the whole RESULT line again with "images" (and "mock" when the ticket has an approved mock).';
