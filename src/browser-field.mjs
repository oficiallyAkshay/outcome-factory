// The `browser` block of a ticket's text: which signed-in apps the ticket needs and which live changes it may make. One fenced block,
// JSON inside, read by code and never by the ticket's words:
//   ```browser
//   { "apps": ["repo"], "changes": [{ "app": "repo", "method": "POST", "path": "/api/x", "times": 3 }] }
//   ```
// `apps` holds names from the settings (adapters.agent.browser.apps) or REPO_APP, the app of the ticket's repository. `changes` is
// optional and each of its apps is in `apps`. Pure: no file, no clock, no browser.
export const REPO_APP = 'repo';
const OPEN = /^(`{3,})browser[ \t]*$/;

// { found: false } | { found: true, line, value } | { found: true, line, fault }. line: the line of the opening fence (1-based).
// A fault names the line of the JSON; a text with two blocks is one fault.
export function readBrowser(text) {
  const rows = String(text ?? '').split(/\r?\n/), blocks = [];
  for (let i = 0; i < rows.length; i++) {
    const open = OPEN.exec(rows[i]);
    if (!open) continue;
    let j = i + 1;
    while (j < rows.length && rows[j].trim() !== open[1]) j++;
    blocks.push({ line: i + 1, body: rows.slice(i + 1, j).join('\n'), closed: j < rows.length });
    i = j;
  }
  if (!blocks.length) return { found: false };
  const [b] = blocks;
  if (blocks.length > 1) return { found: true, line: b.line, fault: `the text holds ${blocks.length} browser blocks, from line ${b.line}: keep one browser block` };
  if (!b.closed) return { found: true, line: b.line, fault: `the browser block that starts at line ${b.line} has no closing fence` };
  try {
    const value = JSON.parse(b.body);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('it is not an object');
    return { found: true, line: b.line, value };
  } catch (e) { return { found: true, line: b.line, fault: `the browser block is not valid JSON at line ${b.line + 1}: ${String(e.message).slice(0, 120)}` }; }
}

// Each fault of a block's value, one sentence each. known: the names of the settings' apps (REPO_APP is always known).
export function browserFaults(value, known = []) {
  const names = [REPO_APP, ...known.filter(n => n !== REPO_APP)], out = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['browser is not an object with apps'];
  const list = (x, what) => Array.isArray(x) && x.every(n => typeof n === 'string' && n.trim()) ? true : (out.push(`browser.${what} is not a list of names`), false);
  const apps = Array.isArray(value.apps) && list(value.apps, 'apps') ? value.apps : null;
  if (!apps) { if (!Array.isArray(value.apps)) out.push('browser.apps is not a list of names'); }
  else for (const a of apps) if (!names.includes(a)) out.push(`browser.apps names "${a}", which the settings lack. Known names: ${names.join(', ')}`);
  if (value.changes !== undefined) {
    if (!Array.isArray(value.changes)) out.push('browser.changes is not a list of { app, method, path }');
    else value.changes.forEach((c, i) => {
      const at = `browser.changes[${i}]`;
      if (!c || typeof c !== 'object') return out.push(`${at} is not an object`);
      if (typeof c.app !== 'string' || !c.app) out.push(`${at} has no app`);
      else if (apps && !apps.includes(c.app)) out.push(`${at} names "${c.app}", which is not in apps`);
      if (typeof c.method !== 'string' || !/^[A-Za-z]+$/.test(c.method)) out.push(`${at} has no method (a word such as POST)`);
      if (typeof c.path !== 'string' || !c.path.startsWith('/')) out.push(`${at} has no path (it starts with /)`);
      if (c.times !== undefined && !(Number.isInteger(c.times) && c.times > 0)) out.push(`${at}.times is not a whole number above 0`);
    });
  }
  for (const k of Object.keys(value)) if (!['apps', 'changes'].includes(k)) out.push(`browser has the field "${k}", which is not known: use apps, changes`);
  return out;
}

export const browserBlock = value => `\`\`\`browser\n${JSON.stringify(value)}\n\`\`\``;
// The text with its one block set to `value`: an old block is replaced, none is added after the text.
export function withBrowser(text, value) {
  const t = String(text ?? '').trimEnd(), r = readBrowser(t);
  if (!r.found || r.fault) return t ? `${t}\n\n${browserBlock(value)}` : browserBlock(value);
  const rows = t.split(/\r?\n/);
  const open = OPEN.exec(rows[r.line - 1])[1];
  let j = r.line; while (j < rows.length && rows[j].trim() !== open) j++;
  return [...rows.slice(0, r.line - 1), browserBlock(value), ...rows.slice(j + 1)].join('\n');
}

// A run that ended blocked with `needs: { app }` asks for an app its block lacks. { app } is the name the answer gives (a trimmed string),
// or null when the answer is no such request.
export const askedApp = needs => (needs && typeof needs === 'object' && !Array.isArray(needs) && 'app' in needs ? String(needs.app ?? '').trim() : null);
// The name of the settings' app of a repository (its `repo`), or null.
export const repoApp = (apps, repo) => (repo ? Object.keys(apps ?? {}).find(n => apps[n]?.repo === repo) ?? null : null);
// The ticket text with `name` added to its block's apps: { body } when the settings hold the name and the block lacks it, else { why }, one
// sentence for the one question that names the app. At most once for each app: a block that holds the name already is a question.
export function addApp(body, name, known = []) {
  if (!name) return { why: 'the step needs an app and names none' };
  const names = [REPO_APP, ...known.filter(n => n !== REPO_APP)];
  if (!names.includes(name)) return { why: `the step needs the app "${name}", which the settings lack. Known names: ${names.join(', ')}` };
  const r = readBrowser(body);
  if (r.fault) return { why: `the step needs the app "${name}", but ${r.fault}` };
  const value = r.found ? r.value : { apps: [] };
  if ((value.apps ?? []).includes(name)) return { why: `the step needs the app "${name}", which the browser block holds already` };
  return { body: withBrowser(body, { ...value, apps: [...(value.apps ?? []), name] }) };
}

// The apps a ticket's text holds changes for (its block's `changes`, each app once). A text with no valid block gives none.
export function changeApps(body) {
  const r = readBrowser(body);
  if (!r.found || r.fault || !Array.isArray(r.value?.changes)) return [];
  return [...new Set(r.value.changes.map(c => c?.app).filter(a => typeof a === 'string' && a.trim()))];
}
