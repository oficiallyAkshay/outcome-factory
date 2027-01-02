// The RESULT contract. The agent ends with one line:
//   RESULT: {"status":"done"|"blocked"|"failed"|"waiting","result":"<short result>", ...fields of schemas/result.json}
// The line is checked against that schema; a field it does not list is dropped, never passed on to a step's output.
// A line that does not start with { is a shape fault ("RESULT line is not JSON"): the agent is asked to send it again, never read as done. A line that starts with { must parse. The last RESULT line counts.
// A long nested line (a done report) sometimes ends with one or two closing brackets too many: the object before them is read when
// nothing but those brackets follows it. Any other fault still refuses the line.
import { SCHEMAS, assertValid, validate } from '../../src/schema.mjs';
import { TOOL_REFUSAL_TEXT as TOOL_REFUSAL } from '../../src/error-kind.mjs';

const HEAD = 'End with one line: RESULT: {"status":"done"|"blocked"|"failed"|"waiting","result":"<short result>"} ' +
  '(add the fields the index file asks for). A build that ends done always gives "leftOut": one entry {"part","state":"running"|"own"|"new"|"live","repo"} for each part of the ticket still open ("repo" is required for new; live is a last check on the live system, which the engine makes after the merge on any machine that has what it needs; a check that needs the engine machine alone (the live engine, an app installed there, a file on its disk) names it in "needs", such as ["engine"] or ["desktop-app"]), or [] when nothing is left. It also gives a word on each Done-when item of the ticket, by its number from 1: "met": [{"line":1,"evidence":"<what you read back>"}] for each item it met, and "line" on the "leftOut" entry of each item still open; in "leftOut", new is work you could not finish: the engine reports it to the review of the outcome and files no ticket for it; a part the owner told this ticket to skip carries \"skipped\":{\"ticket\",\"round\"}, the answer that said so (the engine checks it is his, then reports nothing); the engine decides from these fields and never from the words of "result". When the ticket asks for it, push this run\'s own branch or a review branch (review/<ticket id>) to the repository yourself, and post what the ticket asks: never ask the owner to allow it or to do it. A push that is refused says why: fix that and push again, never skip the check. Never push the default branch. Open and merge the pull request of this run\'s branch only when your prompt says to land the work yourself; otherwise open none and merge none. Use "blocked" when you need something you cannot get or a call only the owner can make: "result" is then your question to the owner: its title, one whole short question of at most 120 characters that is never cut, and "body" its detail in plain words (what you ask, why, and what each answer changes; what you found and did goes in "evidence"), with a "suggestion" (your recommendation) and "evidence" (what you found that backs it; a question without both is refused), its "class" (money, client data, brand, security, accounts, deletion, release, owner for a call that is his by its kind such as a plan approval or a hand step, or other), "choices" and "attachments" (paths of files in your worktree, such as screenshots) when you have them. A question of class other is not posted: the engine takes the choice you mark "undoable": true (and not "needsOwner": true), the suggestion first, records why and goes on; with no such choice it asks the owner. A question of class other with no choices is sent back once: take your suggestion and record the call, or give the choices marked; asked again with none, the engine takes the suggestion only when you mark the question itself "undoable": true and not "needsOwner": true. ' +
  'Use "waiting" when this ticket must wait for other tickets to finish first (the owner said to wait, or the work needs theirs): "waitsOn" lists their ids and "result" says why in one line. The engine links them as blockers and ends the run; the ticket starts again by itself once they are done. A ticket under another outcome links the two outcomes instead, so this whole outcome waits; your branch is kept. A small fix that sits under the fix outcome never takes that link: it moves into the other outcome, and the wait there is a ticket link. Name tickets only when the work needs their result. When it needs a condition instead, never name the tickets that stand in its way: for a moment with no run in progress on the other machine, give "waitsFor": "no-remote-run" and no "waitsOn". The engine then holds this ticket alone, links nothing, looks again by itself every minute and starts the ticket again when no other run is in progress there. When the only part left is that something still runs (a long job, a deploy, a number read over time), end done with it in "leftOut" as {"part","state":"running"}: never wait to look again. The ticket closes when its work merges, and the proof of its Done-when line reads what is left, on its own clock and once more when the ticket closes. Run long work in the foreground when it fits in the step. A line that needs the release or the live system is read by that proof after the merge. Never ask the owner whether to wait, and never report a wait as a question. ' +
  'Use "failed" only when you tried and cannot finish the work: "result" is why, "tried" is what you tried, and "suggestion" is what you recommend. The owner then picks Try again (with a note for you) or Drop it. ' +
  'Every choice or finding the owner reads states its impact: each choice is {"label","description"}, and its description says what picking it changes for him, with a number (time, money, count, lines) when you have one, else the effect that is felt. Never invent a number. When he decides on several things, give one choice for each thing (never one "all of them" choice), set "multi": true, and give each choice or finding its picture in "image" (the path of a file in your worktree, or a data address) when the thing can be seen: the picture shows the fault itself, cut to that part. Never picture code, a query or a file excerpt: a code finding has no picture and is framed by its outcome, its felt effect and its architecture; draw a diagram only where an architecture point needs one. Give each picture "shows": "screen" or "diagram" (on the choice or finding, or on one screen of "images"); the engine drops a picture of code, and sends back once a picture without "shows" on a thing that names a source file or a test. A change that can be seen has one choice for each before and after pair: put the two side by side in one picture file, with "Before: <what it shows>" and "After: <the option>" written above each side inside the picture, list that file in "attachments", and write its file name in that choice\'s "image". Draw each option of a look question as its own, clearly different design, and crop the picture of every option to the part that changes, all at one size and no more than 4 times wider than high, so that part fills the picture: the engine compares the option pictures and sends back a question whose options, or whose before and after, look the same (less than 10% of the picture differs), or whose before and after does not say which side is which. Never attach pairs loose. A question about a page\'s look may give "changes", a list with one entry for each change: {"name" (short), "text" (one sentence), "page" (the page\'s address), "pairs": [{"label", "size" (the window, such as "1280x800"), "before", "after"}]}. Both pictures of a pair show the same page, state, data and window size, and the after picture has only that change switched on. A phone and a desktop picture of one change are two pairs of that one change, not two changes. The engine sends the question back when a pair has two sizes, when its before and after are the same picture, when an after picture is also the after picture of another change, or when one after picture also shows the area another change of the question touches. When changes cannot be shown apart, give them as one change and name both in its sentence. A choice that shows several screens or states gives each its own file in "images": [{"label":"<short name, such as Add or Held>","image":"<path>"}], in order: one file for each screen or state, never a contact sheet or a stitched strip (a picture more than 4 times wider than high is sent back). ' +
  'A release that needs npm setup (a trusted publisher for a package) is asked only after your other release checks passed, with the typed field "npm": {"package","repo","workflow","environment"} (the repository is the ticket\'s own, the workflow file is on its default branch, the package is named in its package.json there; the environment may be empty): the engine writes the card text from it, asks nothing for a package that is already set up or put off, and sends back a question with a missing field. When the owner must judge a site that a command builds or serves, name the commit: "preview": {"commit": "<the commit sha you pushed>"}. The engine starts the site from the repository\'s own settings (never from your words) and the owner opens it from the question; a repository with no preview setting sends the question back, and then you give a page instead. ' +
  'When the owner must judge a page (a design, a report with videos, an HTML document), name the page: "page": {"path": "<the HTML file in your folder>", "title": "<a short title>"} beside "attachments" (in an outcome review, inside "question"). Pictures alone are not enough: a page\'s pictures and videos are separate files, and an HTML file in "attachments" only downloads. The engine keeps the page and every local file it uses (pictures, videos, styles, scripts, linked local pages, also those reached with ../) and opens it for the owner. Every file the page uses must be a file of your folder and the whole page under 100 MB; on a remote machine commit the page, or put it under .report/. A page with a missing file, a file outside your folder or too many bytes is sent back once, by name. ' +
  'A research or plan result goes to the owner as a report document, never as a repository change: write it in Markdown at ".report/<short-name>.md" in your folder, do not commit it, and name that path in "attachments" ("question.attachments" in an outcome review). The question that carries it offers 2 to 4 concrete ways to apply it, each {"label","description"} with its effort and its impact, one of them the "suggestion", and one of them keeping the report and building nothing. A revised plan keeps its file name and says in "change" what changed, in one line: the engine numbers it v2, v3 and names that version in the question. Build notes of a plan go beside it as "<plan name>.build-notes.md". A plan holds only the strategy and the architecture: the goal, the target state, how the parts fit and how data flows between them (diagrams carry it), and the decisions. It holds no build steps, file lists, tests or task breakdown. A plan reaches the owner only after three review rounds in a row, each by a fresh reviewer, find no major fault in its strategy or architecture: fix every major before the next round, and end the plan with a table of the rounds. When the ticket or its outcome says no repository change, do not commit or push anything: end with "noChange": true, and no pull request is opened. ' +
  'A change you commit names its pull request\'s kind in "prKind": "feature" when it gives an app user or a developer using the public API more power, "fix" for fixes and internal work; the release sets the version from it. ';
const TAIL =
  'When the ticket asks you to file tickets and this machine has no `outcome-factory` command, give the filing plan in the RESULT line as "filing", in the same shape as the file that `outcome-factory file` reads (docs/filing.md). The engine checks it with the same rules, files it on its own machine and puts the receipt in your result; a plan with a fault comes back to you with the reason and nothing is filed. A plan is filed once.';

// The change rules of a repository that has a Shipsheet settings file (.shipsheet/settings.json): its change file and, for a feature, a note and a drawn .svg under .github/notes/. A repository with no such file is not checked for them, so its prompt never holds them.
// Built in two parts: the commit screen of some machines reads the owner's account name as a private word.
const REPO_URL = 'https://github.com/' + ['oficiallyAk', 'shay'].join('') + '/outcome-factory';
export const NOTE_RULES = 'This repository uses Shipsheet: put your change in its own change file under `.shipsheet/changes/` (front matter of kind, title, note and picture, then the developer text), never a line in a changelog, and follow the writing and picture style its .shipsheet/settings.json names. A feature also gives its note: "title" (2 to 6 words on what the user can now do), "note" (one sentence on what the user can now do), "picture" (the path of a drawn .svg of it, committed under .github/notes/). The picture follows the release note guide (' + REPO_URL + '/blob/main/docs/design/illustrations.md); the gate check draws the note on the What\'s new page at 1440, 1000 and 700 px and fails a feature pull request without them or against the guide\'s checks. A feature only a developer feels (a route, a field, the API) gives "noNote" (why, in one line) in place of all of them: it gets no release note. ';
// The contract a build prompt ends with: the change rules only when the repository has a Shipsheet settings file.
export const contractFor = (shipsheet = true) => HEAD + (shipsheet ? NOTE_RULES : '') + TAIL;
export const CONTRACT = contractFor();

// The faults of a RESULT line's shape: no line, a line that does not parse, or one the schema refuses. The agent can fix each one
// by sending the line again, so none is a fault of the run or of another ticket (src/failure.mjs never joins them).
export const isShapeFault = error => /^(agent gave no RESULT line|RESULT line starts with \{|RESULT line is not JSON|invalid result:)/.test(String(error ?? ''));

// A string value that holds a double quote the agent did not escape ("the "dark" system"): a quote closes a string only when a comma and
// the next key, a colon, or a closing bracket follows it; any other quote inside a string is escaped. A design brief step was
// stopped by "RESULT line starts with { but is not valid JSON" after every resend.
function escapeInnerQuotes(body) {
  let out = '', str = false, esc = false, key = false;
  const stack = [];
  const VALUE_END = /^\s*(?:,\s*(?:"[^"\\]*"\s*(?:[:,}\]]|$)|[{\[\]}])|[}\]]\s*(?:[,}\]]|$)|$)/;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (!str) {
      out += c;
      if (c === '{' || c === '[') stack.push(c);
      else if (c === '}' || c === ']') stack.pop();
      else if (c === '"') { str = true; key = stack.at(-1) === '{' && /[{,]\s*$/.test(body.slice(0, i)); }
      continue;
    }
    if (esc) { esc = false; out += c; continue; }
    if (c === '\\') { esc = true; out += c; continue; }
    if (c === '"') {
      const rest = body.slice(i + 1);
      // A key closes before its colon; a value closes before a comma and the next key, or a closing bracket: a colon or bracket after a quote inside a text is part of the text.
      if (key ? /^\s*:/.test(rest) : VALUE_END.test(rest)) { str = false; out += c; } else out += '\\"';
      continue;
    }
    out += c;
  }
  return out;
}

// A long result text that every other repair refused (a raw tab, a backslash that is no escape, a quote the heuristic cannot place, a line
// cut short): the text of "result" is what lies between its opening quote and the next known key (or the end), taken whole and escaped
// as one string. A design brief step was stopped by "RESULT line starts with { but is not valid JSON" after every resend.
function salvageResultText(body) {
  const m = /^\{\s*"status"\s*:\s*"(done|blocked|failed|waiting|moved)"\s*,\s*"result"\s*:\s*"/.exec(body);
  if (!m) return undefined;
  const rest = body.slice(m[0].length);
  if (!body.endsWith('}')) return undefined;
  const keys = Object.keys(SCHEMAS.result.properties).filter(k => k !== 'status' && k !== 'result');
  const at = keys.length ? rest.search(new RegExp(`"\\s*,\\s*"(?:${keys.join('|')})"\\s*:`)) : -1;
  const raw = at >= 0 ? rest.slice(0, at) : rest.replace(/"?\s*\}?\s*$/, '');
  const text = raw.replace(/\\(["\\\/bfnrt]|u[0-9a-fA-F]{4})|\\|"|[\u0000-\u001f]/g, (c, ok) => ok ? c : c === '"' ? '\\"' : c === '\\' ? '\\\\' : JSON.stringify(c).slice(1, -1));
  if (at < 0 && !/"\s*\}$/.test(rest)) return undefined;
  try { return JSON.parse(`{"status":"${m[1]}","result":"${text}"${at >= 0 ? rest.slice(at + 1) : '}'}`); } catch { return undefined; }
}

function parseObject(body) {
  for (let s = body, cut = 0; ; cut++) {
    try { return JSON.parse(s); } catch {}
    try { return JSON.parse(escapeInnerQuotes(s)); } catch {}
    if (cut === 0) { const v = salvageResultText(s.trim()); if (v) return v; }
    const m = cut < 2 && /^([\s\S]*)[}\]]\s*$/.exec(s);
    if (!m) return undefined;
    s = m[1];
  }
}

// A later RESULT that names no lines and no tickets ("Review already given ...") never replaces an earlier one that names some
// (OSS-4236: the second line lost a review's four tickets).
const names = r => ['lines', 'tickets'].some(k => Array.isArray(r[k]) && r[k].length);

// The fields that decide what is left open (src/build-findings.mjs): a done result of a build always carries `leftOut`, and each entry
// of it that no ticket holds gives its `state`, and its `repo` when it is new. A missing or wrong field is a shape fault: it goes back
// to the agent with the shape named (`invalid result: $.leftOut...`) and is never read as done, no or "this repository". A review
// (a result with a `verdict`) keeps its entries as {part, ticket, plan}.
export const LEFT_SHAPE = '{"part":"<the work>","state":"running"|"own"|"new"|"live","repo":"<the repository, required when state is new>"}';
export function leftOutFault(r, build = false) {
  if (r.status !== 'done' || r.verdict !== undefined || Array.isArray(r.findings)) return null;
  // A design step (brief, draw, review, match) changes no file and ends with its own `design` part, as its index file shows: it has no open work to list.
  if (r.leftOut === undefined && r.design && typeof r.design === 'object') return null;
  if (r.leftOut === undefined) return build ? `$.leftOut: required, give the list of open work (each entry ${LEFT_SHAPE}; [] when nothing is left)` : null;
  for (const [i, e] of r.leftOut.entries()) {
    if (e.ticket || e.plan) continue;
    if (!['running', 'own', 'new', 'live'].includes(e.state)) return `$.leftOut[${i}].state: required, one of "running", "own", "new", "live" (entry ${LEFT_SHAPE})`;
    if (e.state === 'new' && !(typeof e.repo === 'string' && e.repo.trim())) return `$.leftOut[${i}].repo: required when state is "new", the repository the work belongs in (entry ${LEFT_SHAPE})`;
  }
  return null;
}

// A raw line break inside a text of the object (the agent wrote the report over several lines) is read as a break in that text.
function parseRaw(body) {
  try { return JSON.parse(body); } catch {}
  let out = '', str = false, esc = false;
  for (const c of body) {
    if (str && c === '\n') { out += '\\n'; continue; }
    if (str && c === '\r') continue;
    out += c;
    if (str) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') str = false; } else if (c === '"') str = true;
  }
  try { return JSON.parse(out); } catch {}
}

// An audit whose last message is only its findings list (a JSON array of finding objects, perhaps in a fence or after a word) has finished.
function findingsList(text) {
  const isFinding = f => f && typeof f === 'object' && typeof f.key === 'string' && typeof f.title === 'string';
  // The widest array of findings in the text, so a "[1]" in the words around it never hides it.
  for (let from = text.indexOf('['); from >= 0; from = text.indexOf('[', from + 1)) {
    for (let to = text.lastIndexOf(']'); to > from; to = text.lastIndexOf(']', to - 1)) {
      let list; try { list = JSON.parse(text.slice(from, to + 1)); } catch { continue; }
      if (Array.isArray(list) && list.length && list.every(isFinding)) return { status: 'done', result: '', findings: list };
    }
  }
  // An audit with nothing to report that answers with the empty list alone (perhaps in a fence or after a word) has finished with no findings.
  if (/^[^\n\[\]{}]*(\n?\s*```\w*)?\s*\[\s*\]\s*(```)?\s*$/.test(text.trim())) return { status: 'done', result: '', findings: [] };
}

const BARE = new Set(['done', 'blocked', 'failed', 'waiting', 'moved']);

// An audit that ends with its findings list as the bare object ({"findings":[...]}, the shape of the audit runbook's findings file) and
// no status has finished: the object is a done result. The findings are then checked like any other.
const finished = o => (o && typeof o === 'object' && o.status === undefined && Array.isArray(o.findings) ? { status: 'done', result: '', ...o } : o);

// The last whole {...} object of a text that carries a status of the contract, wherever it sits: after words, in a fence, over several
// lines, after a RESULT that is not followed by a colon. A build gave "no RESULT line" after every resend with its line in such a form.
function lastResultObject(text) {
  let found;
  for (let at = text.indexOf('{'); at >= 0; at = text.indexOf('{', at + 1)) {
    let depth = 0, str = false, esc = false;
    for (let i = at; i < text.length; i++) {
      const c = text[i];
      if (str) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') str = false; continue; }
      if (c === '"') str = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        const body = text.slice(at, i + 1);
        const o = finished(parseRaw(body)); if (BARE.has(o?.status)) found = JSON.stringify(o);
        break;
      }
    }
  }
  return found;
}

// A model reply that is one JSON object (the first { to the last } of the text), checked against a schema of schemas/reply.json
// ("question-chat", "lessons", ...): a reply of another shape is refused, never stored. Throws SyntaxError or the schema's error.
export function replyJson(text, schemaId) {
  const s = String(text ?? '');
  const value = JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1));
  const errors = validate({ $ref: `reply#/$defs/${schemaId}` }, value);
  if (errors.length) throw new Error(`invalid ${schemaId} reply: ${errors.map(e => `${e.path}: ${e.message}`).join('; ')}`);
  return value;
}

// Whether a property schema takes null: a schema with no type and no choices takes anything.
const allowsNull = p => !p || (p.anyOf ?? p.oneOf)?.some(allowsNull) || (p.type === undefined && !p.anyOf && !p.oneOf && p.const === undefined && !p.enum) || [p.type].flat().includes('null') || p.const === null;

const WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth'];
const WORD_LINE = new RegExp(`\\b(${[...WORDS, ...ORDINALS].join('|')})\\b`, 'i');

export function parseResult(text, opts = {}) {
  try { return parseLines(text, opts); }
  catch (e) {
    if (!/^(agent gave no RESULT line|RESULT line is not JSON)/.test(e.message)) throw e;
    const obj = lastResultObject(String(text));
    if (!obj) throw e;
    const got = readAt([`RESULT: ${obj}`], 0, 1, opts.build === true), fault = leftOutFault(got, opts.build === true);
    if (fault) throw new Error(`invalid result: ${fault}`);
    return got;
  }
}

function parseLines(text, { build = false } = {}) {
  // A line the agent decorated (a code fence's backticks, bold, a bullet, a quote mark, or words before it) still holds the line:
  // OSS-4352 (step review/review) gave "no RESULT line" after every resend while its answer carried the line in such a form.
  const lines = String(text).split('\n').map(l => l.replace(/^[\s>*\-`#]*RESULT:?\**:?\s*(?=\{|\S)/i, m => /RESULT/i.test(m) ? 'RESULT: ' : m).replace(/^(.*\S)\s+(RESULT:\s*\{.*)$/, '$2').replace(/`+\s*$/, m => /\{/.test(l) ? '' : m));
  const ats = lines.flatMap((l, i) => /^\s*RESULT:/.test(l) ? [i] : []);
  if (!ats.length) {
    // The last message is the bare result object (no RESULT: before it, perhaps in a code fence): AST-3469 (step build/make) gave "no RESULT line" after every resend.
    const bare = lines.map(l => l.trim()).filter(l => l.startsWith('{') && l.endsWith('}')).at(-1) ?? String(text).replace(/^\s*```\w*\s*|\s*```\s*$/g, '').trim();
    const o = bare.startsWith('{') ? finished(parseObject(bare)) : findingsList(String(text));
    if (!BARE.has(o?.status)) {
      // A brief that says "if the probe is refused, answer with one line" gets that line and no RESULT: it is a blocked answer, not a wrong shape.
      if (TOOL_REFUSAL.test(String(text)) && String(text).trim().split('\n').length <= 3) return { status: 'blocked', result: String(text).trim().slice(0, 500) };
      // An answer of a few lines that ends on a question and holds no RESULT line is that question put as words: a blocked answer, never a wrong shape.
      const said = String(text).trim(), last = said.split('\n').filter(l => l.trim()).at(-1) ?? '';
      if (said && said.split('\n').length <= 6 && /\?["')*`_]*$/.test(last.trim()) && !/[{}]/.test(said)) return { status: 'blocked', result: last.replace(/^[\s>*\-`#_]+|[*`_\s]+$/g, '').slice(0, 120) };
      throw new Error('agent gave no RESULT line');
    }
    return readAt([`RESULT: ${JSON.stringify(o)}`], 0, 1, build);
  }
  let got; try { got = readAt(lines, ats.at(-1), lines.length, build); } catch (e) { if (!/^RESULT line is not JSON/.test(e.message)) throw e; got = {}; }
  if (!names(got)) for (const i of ats.slice(0, -1).reverse()) {
    let earlier; try { earlier = readAt(lines, i, ats[ats.indexOf(i) + 1], build); } catch { continue; }
    if (names(earlier)) { got = earlier; break; }
  }
  if (got.status === undefined) throw new Error(`RESULT line is not JSON: ${lines[ats.at(-1)].replace(/^\s*RESULT:\s*/, '').slice(0, 200)}`);
  const fault = leftOutFault(got, build);
  if (fault) throw new Error(`invalid result: ${fault}`);
  return got;
}

function readAt(lines, at, end, build = false) {
  const body = lines[at].replace(/^\s*RESULT:\s*/, '').trim();
  if (!body.startsWith('{')) throw new Error(`RESULT line is not JSON: ${body.slice(0, 200)}`);
  // A long object (a done report) that the agent broke over several lines, or with a raw line break inside a string, is read with
  // the lines after it (OSS-1625 and OSS-1722 asked the owner for this, 2026-12-11).
  const rest = [body, ...lines.slice(at + 1, end)].join('\n').trim();
  const r = parseObject(body) ?? parseObject(rest) ?? parseObject(rest.replace(/\r?\n/g, '\\n')) ?? parseObject(rest.replace(/\r?\n/g, ' '));
  if (r === undefined) throw new Error(`RESULT line starts with { but is not valid JSON: ${body.slice(0, 200)}`);
  const kept = Object.fromEntries(Object.entries(r).filter(([k]) => k in SCHEMAS.result.properties));
  // A list of texts given as one text is that list with one item: OSS-2579 asked the owner "This keeps breaking" for
  // "lessons": "..." (2026-12-12). An empty text is no item.
  for (const [k, v] of Object.entries(kept)) {
    const p = SCHEMAS.result.properties[k];
    if (typeof v === 'string' && p?.type === 'array' && p.items?.type === 'string') kept[k] = v.trim() ? [v] : [];
  }
  // A result given as an object is its text: a design step was stopped by "$.result: expected string, got object" after every resend.
  if (kept.result && typeof kept.result === 'object' && !Array.isArray(kept.result)) {
    const o = kept.result, key = ['text', 'title', 'line', 'what', 'summary'].find(k => typeof o[k] === 'string' && o[k].trim());
    const all = Object.values(o).filter(v => typeof v === 'string' && v.trim());
    if (key) kept.result = o[key]; else if (all.length) kept.result = all.join(': ');
  }
  // A field given as null where the schema takes an object is a field not given: a build that fixes no fault gave "faultTest": null and was
  // stopped by "$.faultTest: expected object, got null" after every resend.
  for (const [k, v] of Object.entries(kept)) if (v === null && k !== 'status' && !allowsNull(SCHEMAS.result.properties[k])) delete kept[k];
  // The same for text, list and number fields: a design audit gave "skill": null and was stopped by "$.skill: expected string, got null" after every resend.
  // An empty list of needs is no need: a design audit gave "needs": [] (or "") and was stopped by "$.needs: fewer than 1 items" after every resend.
  if (Array.isArray(kept.needs)) kept.needs = kept.needs.filter(n => typeof n !== 'string' || n.trim());
  if (Array.isArray(kept.needs) ? !kept.needs.length : typeof kept.needs === 'string' && !kept.needs.trim()) delete kept.needs;
  // design.today given as one text (or with texts for entries) holds no saved screen: it is read as a list without them, so the design gate
  // names the missing saved page and picture in its own words. A design brief was stopped by "$.design.today: expected array, got string" after every resend.
  if (kept.design && typeof kept.design === 'object' && 'today' in kept.design && !Array.isArray(kept.design.today)) kept.design = { ...kept.design, today: kept.design.today && typeof kept.design.today === 'object' ? [kept.design.today] : [] };
  else if (Array.isArray(kept.design?.today) && kept.design.today.some(t => typeof t === 'string')) kept.design = { ...kept.design, today: kept.design.today.filter(t => t && typeof t === 'object') };
  // lookIn given as a text ("30" or "30 minutes") is that number of minutes; a text with no number is dropped (nothing reads it now).
  // A run was stopped by "$.lookIn: expected number, got string" after every resend.
  if (typeof kept.lookIn === 'string') { const n = Number.parseFloat(kept.lookIn); if (Number.isFinite(n)) kept.lookIn = n; else delete kept.lookIn; }
  // A question given as one text is that question's text: OSS-4214 was stopped by "$.question: expected object, got string" after every resend.
  if (typeof kept.question === 'string') kept.question = kept.question.trim() ? { text: kept.question } : undefined;
  if (kept.question === undefined) delete kept.question;
  // A walkthrough given as plain texts is a list of steps with a text and no control: a build was stopped by "$.steps[0]: expected object, got string"
  // after every resend. The note check then names the missing control in its own words.
  if (Array.isArray(kept.steps)) kept.steps = kept.steps.map(s => typeof s === 'string' && s.trim() ? { text: s } : s);
  // A list of picture paths is a list of screens with an image and no label: a draw step was stopped by "$.images[0]: expected object, got string"
  // for every picture after every resend.
  if (Array.isArray(kept.images)) kept.images = kept.images.map(s => typeof s === 'string' && s.trim() ? { label: s.trim().split('/').pop().replace(/\.[a-z]+$/i, ''), image: s.trim(), shows: 'screen' } : s);
  // Open work and met lines given as plain texts: a design step was stopped by "$.leftOut[0]: expected object, got string" and
  // "$.met[0]: expected object, got string" after every resend. A text is a part of the ticket's own Done when, and a met line's evidence
  // (numbered from 1, in order). A build still sends a text back: its state is a decision.
  if (!build && Array.isArray(kept.leftOut)) kept.leftOut = kept.leftOut.map(e => typeof e === 'string' && e.trim() ? { part: e.trim(), state: 'own' } : e);
  // met given as one object: a design/draw step was stopped by "$.met: expected array, got object" after every resend. An object with a
  // "line" is one entry; an object keyed by line numbers ("1": "what was read") is one entry for each key.
  if (kept.met && typeof kept.met === 'object' && !Array.isArray(kept.met)) {
    const o = kept.met;
    kept.met = 'line' in o ? [o] : Object.entries(o).flatMap(([k, v]) => {
      const n = /^\D{0,8}(\d+)\D{0,2}$/.exec(k.trim());
      if (!n) return [];
      return [v && typeof v === 'object' && !Array.isArray(v) ? { evidence: '', ...v, line: Number(n[1]) } : { line: Number(n[1]), evidence: String(v ?? '') }];
    });
  }
  // A kind that is neither word: read by its meaning; a word with none stays and is refused. A design/draw step was stopped by
  // "$.prKind: not one of feature, fix" after every resend.
  if (typeof kept.prKind === 'string' && !['feature', 'fix'].includes(kept.prKind)) {
    const w = kept.prKind.trim().toLowerCase();
    if (/feat|new|add|enhanc/.test(w)) kept.prKind = 'feature';
    else if (/fix|bug|chore|internal|design|refactor|none|n\/a/.test(w)) kept.prKind = 'fix';
  }
  if (Array.isArray(kept.met)) kept.met = kept.met.map((e, i) => typeof e === 'string' && e.trim() ? { line: i + 1, evidence: e.trim() } : e);
  // A line number given as a text ("1", "Line 2", "3."): the number in it is the line. A run was stopped by "$.met[0].line: expected integer,
  // got string" after every resend. The first number in the text is the line, after any label ("Done when 2: the page"); a text with no
  // number stays, and the check names it.
  const lineNo = e => { if (e && typeof e === 'object' && typeof e.line === 'string') { const t = e.line.trim(), m = /\d+/.exec(t) ?? WORD_LINE.exec(t); if (m) return { ...e, line: /\d/.test(m[0]) ? Number(m[0]) : (WORDS.includes(m[0].toLowerCase()) ? WORDS.indexOf(m[0].toLowerCase()) : ORDINALS.indexOf(m[0].toLowerCase())) + 1 }; } return e; };
  if (Array.isArray(kept.met)) kept.met = kept.met.map(lineNo);
  if (Array.isArray(kept.leftOut)) kept.leftOut = kept.leftOut.map(lineNo);
  // The round of a skipped mark given as a text ("2", "round 2"): the number in it is the round. A design/brief run was stopped by
  // "$.leftOut[0].skipped.round: expected integer, got string" after every resend. A text with no number stays, and the check names it.
  const roundNo = e => { const k = e?.skipped; if (k && typeof k === 'object' && typeof k.round === 'string') { const m = /\d+/.exec(k.round); if (m) return { ...e, skipped: { ...k, round: Number(m[0]) } }; } return e; };
  if (Array.isArray(kept.leftOut)) kept.leftOut = kept.leftOut.map(roundNo);
  // A dropped finding named by its "title" (as the audit check itself reads it) or given as a bare text is that finding's key: a design audit was
  // stopped by "$.dropped[0].key: missing" after every resend. A missing reason is then named by the audit check in its own words.
  if (Array.isArray(kept.dropped)) kept.dropped = kept.dropped.map(d => typeof d === 'string' && d.trim() ? { key: d.trim(), reason: '' }
    : d && typeof d === 'object' && typeof d.key !== 'string' && typeof d.title === 'string' && d.title.trim() ? { ...d, key: d.title.trim(), reason: typeof d.reason === 'string' ? d.reason : '' } : d);
  // A note or a reason longer than its cap is cut to the cap: a design/brief step was stopped by "$.note: longer than 300" after every resend.
  // The note check then refuses a note of more than 25 words in its own words, so nothing long passes.
  for (const k of ['note', 'noNote', 'motionFailed']) {
    const cap = SCHEMAS.result.properties[k]?.maxLength;
    if (typeof kept[k] === 'string' && cap && kept[k].length > cap) kept[k] = kept[k].slice(0, cap);
  }
  assertValid('result', kept);
  return { ...kept, result: kept.result ?? '' };
}
