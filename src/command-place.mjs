// Where the commands of a question can run, and why in plain words.
// One function takes the commands (and the typed facts a build gave with them) and gives a place, a reason and the machine's name.
// The facts are never trusted: the place comes from the commands alone, and a fact can only add a need or name a machine, never take a need away.
// Each command keeps every need it has (machine, sign-in, file, password, undo). The strictest need only picks the card.

const PLACES = ['here', 'machine', 'sign-in', 'file', 'password', 'undo', 'nowhere'];
// The strictest first.
const STRICT = ['nowhere', 'undo', 'password', 'file', 'sign-in', 'machine', 'here'];
const rank = p => STRICT.indexOf(p);
export const strictest = places => places.reduce((a, b) => (rank(b) < rank(a) ? b : a), 'here');

// Control characters and invisible marks, read by code point so the source holds none of them.
const INVISIBLE_RANGES = [[0, 8], [11, 31], [127, 159], [173, 173], [1564, 1564], [6158, 6158], [8203, 8207], [8232, 8238], [8288, 8292], [8294, 8303], [65279, 65279], [65529, 65531]];
const INVISIBLE = { test: text => { for (const ch of String(text)) { const c = ch.codePointAt(0); if (INVISIBLE_RANGES.some(([a, b]) => c >= a && c <= b)) return true; } return false; } };
const OWN_API = /(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\/api\/)/i;
const INLINE = /^(eval|exec)$|^(node|nodejs|deno|bun)$|^(python3?|ruby|perl|php)$|^(sh|bash|zsh|fish)$/;
const SECRET = /^(op|security|printenv|env|keyctl|gpg|pass|vault)$|(^|\/)(\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.env)(\/|$|\.)|railway\s+variables|find-(generic|internet)-password/i;
const SAFETY_OFF = /--no-verify|--insecure|--no-check-certificate|--trust-all|--skip-checks|master-disable|csrutil|NODE_TLS_REJECT_UNAUTHORIZED|sslVerify=false|chmod\s+-R\s+777|--no-gpg-sign/i;
const DOWNLOAD = /^(curl|wget|fetch|iwr)$/;
export const BLANK = /<[^<>\n]{1,60}>|\[(your|the)[^\]\n]*\]|\{\{[^}\n]*\}\}|\b(YOUR|CHANGEME|REPLACE)[_A-Z]*\b|\bTODO\b|\bXXX+\b|\.\.\./i;

// The owner pastes a command as it is, in a new Terminal window, and does not know where any repository lies on his machine.
// The faults that stop that: a blank to fill, words in place of a command, and a step that only works inside a folder it does not name.
const PROSE = /^[A-Z][a-z]+\s+[a-z]|^[A-Z][a-z]+:\s/;
const ROOTED = /^(~|\/|\$HOME\b|\$\{HOME\})/;
const FREE_GIT = /^(clone|ls-remote|config|init|version|help|--version)$/;
const SLUG = /^(https:\/\/github\.com\/)?[\w.-]+\/[\w.-]+/;
// A step that reads the folder it runs in, with no folder named.
function needsFolder(t) {
  const [p, s] = t, after = flag => t[t.indexOf(flag) + 1];
  if (p === 'git') return t.includes('-C') ? !ROOTED.test(after('-C') ?? '') : !FREE_GIT.test(s ?? '');
  if (p === 'gh') return ['pr', 'run', 'issue', 'release', 'workflow', 'secret', 'variable'].includes(s) && !has(t, '-R', '--repo', '--org', '--user') && !t.some(w => w.startsWith('https://')) && s !== 'status'
    || (s === 'repo' && ['view', 'edit', 'archive', 'unarchive', 'delete', 'sync'].includes(t[2]) && !t.slice(3).some(w => SLUG.test(w)));
  if (['npm', 'pnpm', 'yarn'].includes(p)) return ['run', 'test', 'start', 'ci', 'publish', 'install', 'version', 'pack'].includes(s) && !has(t, '-g', '--global') && !(has(t, '--prefix') && ROOTED.test(after('--prefix') ?? ''));
  const file = ['node', 'bash', 'sh', 'zsh', 'python', 'python3'].includes(p) ? t.slice(1).find(w => !w.startsWith('-')) : p;
  return /\.(sh|mjs|js|cjs|py)$/.test(file ?? '') && !ROOTED.test(file);
}
export function commandFaults(commands) {
  let rooted = false; // an earlier step went to a full folder, and the same window keeps it
  const faults = [];
  for (const raw of (Array.isArray(commands) ? commands : []).map(c => String(c ?? '').trim()).filter(Boolean)) {
    const short = raw.length > 80 ? `${raw.slice(0, 80).trim()} [cut]` : raw;
    const blank = raw.replace(/(?<=[\w}~^])\.\.\.(?=\w)/g, '..').match(BLANK)?.[0] ?? raw.match(/\/?path\/to\/[\w./-]*/)?.[0]; // a...b is a range of git
    if (blank) { faults.push(`the command "${short}" has a blank to fill: ${blank}`); continue; }
    if (PROSE.test(raw)) { faults.push(`"${short}" is words, not a command`); continue; }
    for (const part of raw.split(/&&|\|\||;|\n/)) {
      const t = words(part.trim());
      if (t[0] === 'cd') { rooted = ROOTED.test(t[1] ?? '') || (rooted && !!t[1]); if (rooted) continue; faults.push(`the command "${short}" goes to a folder with no full path`); break; }
      if (!rooted && needsFolder(t)) { faults.push(`the command "${short}" works only inside a folder it does not name`); break; }
    }
  }
  return faults;
}
export const READY_COMMANDS = 'Each entry of "commands" runs as it is pasted in a new Terminal window: no blank to fill, no words around it. The owner does not know where a repository lies on his machine: use a command that needs no folder (gh with -R owner/name), or write the full folder from ~ that you checked is there, or make a new copy first (git clone to a full folder). A secret value is never a blank: use a command that asks for it. When you can do the step yourself, do it and do not ask.';

// Split on spaces, keeping quoted text whole.
export function words(text) {
  const out = []; let cur = ''; let q = null; let any = false;
  for (const ch of String(text)) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

const has = (t, ...flags) => t.some(w => flags.includes(w) || flags.some(f => f.length > 2 && w.startsWith(`${f}=`)));
const shortFlag = (t, ch) => t.some(w => /^-[A-Za-z]+$/.test(w) && w.includes(ch));

// Reversible programs and subcommands. Anything not here is `nowhere`.
const SAFE = {
  git: ['status', 'log', 'diff', 'show', 'fetch', 'pull', 'merge', 'checkout', 'switch', 'branch', 'tag', 'add', 'commit', 'push', 'remote', 'rev-parse', 'ls-remote', 'worktree'],
  gh: ['pr', 'run', 'issue', 'auth', 'repo', 'release', 'workflow list', 'workflow view'],
  npm: ['view', 'ls', 'whoami', 'login', 'ping'],
  railway: ['login', 'status', 'logs', 'whoami'],
  launchctl: ['list', 'print', 'kickstart'],
  brew: ['list', 'info', 'install'],
  tailscale: ['status', 'ip'],
  docker: ['ps', 'logs', 'images'],
  node: ['--version', '-v'],
  ls: null, pwd: null, which: null, mkdir: null, ps: null, df: null, uname: null, whoami: null, date: null,
};
const GH_SAFE = { pr: ['view', 'list', 'checks', 'status', 'diff', 'create'], run: ['view', 'list', 'rerun', 'watch'], issue: ['view', 'list', 'status'], auth: ['status', 'login', 'refresh'], repo: ['view', 'list', 'clone'], release: ['view', 'list'] };
// The same sets in the engine's own words: what loses work or goes out for good.
function undoKind(t) {
  const [p, s] = t;
  if (p === 'rm' || p === 'rmdir' || p === 'shred') return 'delete files';
  if (p === 'git') {
    if (s === 'push' && (has(t, '--force', '-f', '--force-with-lease', '--delete', '-d', '--mirror', '--prune') || shortFlag(t, 'f') || t.some(w => /^\+?:[^\s]|^\+\S/.test(w)))) return 'push over or delete remote history';
    if (s === 'reset' && has(t, '--hard')) return 'rewrite history';
    if (['rebase', 'filter-branch', 'filter-repo', 'replay'].includes(s)) return 'rewrite history';
    if (s === 'commit' && has(t, '--amend')) return 'rewrite history';
    if (s === 'clean') return 'delete files';
    if (s === 'branch' && (has(t, '-d', '-D', '--delete') || shortFlag(t, 'D') || shortFlag(t, 'd'))) return 'delete a branch';
    if (s === 'tag' && (has(t, '-d', '--delete'))) return 'delete a tag';
    if (s === 'stash' && ['drop', 'clear'].includes(t[2])) return 'delete saved work';
  }
  if (p === 'gh') {
    if (s === 'repo' && ['delete', 'archive', 'rename', 'transfer'].includes(t[2])) return 'delete a repository';
    if (s === 'repo' && t[2] === 'edit' && has(t, '--visibility') && t.includes('public')) return 'make public';
    if (s === 'release' && ['delete', 'create', 'upload'].includes(t[2])) return t[2] === 'delete' ? 'delete a release' : 'publish';
    if (['pr', 'issue'].includes(s) && ['merge', 'close', 'delete'].includes(t[2])) return 'merge or close';
    if (s === 'run' && t[2] === 'delete') return 'delete data';
    if (s === 'secret' && t[2] === 'delete') return 'delete data';
  }
  if (p === 'npm' && ['publish', 'unpublish', 'deprecate', 'dist-tag', 'access', 'owner', 'token'].includes(s) && !(s === 'dist-tag' && ['ls', 'list'].includes(t[2]))) return 'publish';
  if (p === 'docker' && (['volume', 'system', 'image', 'container', 'network'].includes(s) && ['rm', 'prune', 'remove'].includes(t[2]))) return 'delete a volume or data';
  if (p === 'railway' && (['volume', 'service', 'environment', 'project'].includes(s) && ['delete', 'remove'].includes(t[2]))) return 'delete a volume or data';
  if (/^(drop|truncate)$/i.test(p) || t.some(w => /\b(drop\s+(table|database)|delete\s+from)\b/i.test(w))) return 'delete data';
  if (p === 'launchctl' && ['remove', 'bootout'].includes(s)) return 'delete data';
  return null;
}

// What the engine can name as the target of a loss: the words after the program's own words, else a fixed name for what the command takes.
const SKIP = { git: 2, npm: 2, gh: 3, docker: 3, railway: 3 };
const IMPLIED = { 'git reset': 'the working folder', 'git clean': 'the working folder', 'git stash': 'saved work', 'git rebase': 'the current branch', 'git filter-branch': 'the whole history', 'git filter-repo': 'the whole history', 'git replay': 'the current branch', 'git commit': 'the last commit' };
function targetOf(t) {
  const rest = t.slice(SKIP[t[0]] ?? 1).filter(w => w && !w.startsWith('-'));
  if (t[0] === 'git' && t[1] === 'push' && t.some(w => /^\+?:|^\+\S/.test(w))) return rest.join(' ');
  return rest.join(' ') || IMPLIED[`${t[0]} ${t[1]}`] || '';
}
// The engine's own line for a loss, written from its own list and never from the build's words.
export const lossLine = (kind, target) => `Loss: ${kind}. Target: ${target || 'nowhere'}.`;

function listed(t) {
  const [p, s] = t;
  if (!(p in SAFE)) return false;
  if (SAFE[p] === null) return true;
  if (p === 'gh') return s in GH_SAFE && GH_SAFE[s].includes(t[2]);
  if (p === 'node') return SAFE.node.includes(s);
  return SAFE[p].includes(s);
}

// A program the command runs that needs a sign-in or a new right.
function signIn(t) {
  const [p, s] = t;
  const rights = [];
  if (p === 'gh' && s === 'auth' && ['login', 'refresh'].includes(t[2])) rights.push({ service: p, right: t.includes('-s') || has(t, '--scopes') ? 'new scope' : 'login' });
  if ((p === 'npm' || p === 'railway') && s === 'login') rights.push({ service: p, right: 'login' });
  return rights;
}

function scriptOf(t) {
  const [p, a] = t;
  if (/^(\.\/|\.\.\/|\/|~\/)/.test(p) || /^[\w.-]+\/[\w./-]+\.(sh|mjs|js|cjs|py)$/.test(p)) return p;
  if (['node', 'bash', 'sh', 'zsh', 'python', 'python3'].includes(p) && a && !a.startsWith('-') && /\.(sh|mjs|js|cjs|py)$/.test(a)) return a;
  if (p === 'node' && a === '--test' && t[2] && /\.(mjs|js|cjs)$/.test(t[2])) return t[2];
  return null;
}
const cleanPath = s => s.replace(/^\.\//, '');

const ASKS_INPUT = /^(read|vi|vim|nano|emacs|less|more|top|htop|passwd|ssh|telnet|ftp|mysql|psql|python3?|node|irb)$/;

// One command: its place and every need it has.
function one(command, facts, env) {
  const raw = String(command ?? '');
  const base = { command: raw, needs: [], place: 'nowhere', reason: '' };
  const no = reason => ({ ...base, place: 'nowhere', needs: ['nowhere'], reason });
  if (INVISIBLE.test(raw)) return no('The command holds a hidden control character, so what it does cannot be read.');
  if (OWN_API.test(raw) || (env.enginePort && raw.includes(String(env.enginePort)))) return no('The command calls the engine\'s own API, which the engine never runs for a question.');
  // A chain of plain steps goes back to the build; any other joining is refused.
  const bare = raw.replace(/<[^<>\n|&;$`]{1,60}>/g, 'X'); // a blank such as <your file> is no redirect
  const hard = /\|\||\||`|\$\(|\$\{|[<>]|(^|[^&])&([^&]|$)/.test(bare);
  const chain = !hard && /&&|;|\n/.test(bare);
  if (hard) return no(/\|/.test(raw) && !/\|\|/.test(raw) ? 'The command has a pipe, so what it does cannot be checked before it runs.' : 'The command has a pipe, a substitution or a redirect, so what it does cannot be checked before it runs.');
  if (chain) return { ...base, place: 'nowhere', needs: ['nowhere'], chain: true, reason: 'The command joins several steps. The build gives each step as its own entry.' };
  let t = words(raw);
  if (!t.length) return no('The command is empty.');
  const needs = new Set();
  const reasons = [];
  const sudo = ['sudo', 'doas', 'su'].includes(t[0]);
  if (sudo) { needs.add('password'); reasons.push('It needs root, which asks for your password.'); t = t.slice(1); }
  if (!t.length) return { ...base, place: 'password', needs: ['password'], reason: reasons.join(' ') };
  if (SAFETY_OFF.test(raw)) return no('The command turns off a safety check.');
  if (SECRET.test(raw) || SECRET.test(t[0])) return no('The command reads a secret store.');
  if (DOWNLOAD.test(t[0])) return no('The command downloads code, and only a program on the reversible list runs here.');
  if (INLINE.test(t[0]) && (has(t, '-e', '-c', '-p', '--eval', '--print', '-r', '-m') || ['eval', 'exec'].includes(t[0]) || shortFlag(t, 'c') || shortFlag(t, 'e'))) return no('The command holds code in the command, so what it does cannot be read from its name.');
  if (t.some(w => /^\w+=/.test(w) && w === t[0])) return no('The command sets a variable before the program, so it is not on the reversible list.');
  if (t[0] === 'gh' && t[1] === 'api') return no('The command is a raw API call, so what it changes cannot be read from its name.');
  const loss = undoKind(t);
  let lossInfo = null;
  if (loss) {
    const target = targetOf(t);
    if (!target) return no(`The engine cannot name what the command would lose (${loss}), so it is not run here.`);
    lossInfo = { kind: loss, target, line: lossLine(loss, target) };
  }
  if (loss) { needs.add('undo'); reasons.push(`It can lose work you cannot get back (${loss}); you are asked before it runs.`); }
  const script = scriptOf(t);
  let scriptInfo = null;
  if (script) {
    const repo = facts.script?.repo;
    const repoEnv = repo ? env.repos?.[repo] : null;
    const files = new Set((repoEnv?.files ?? []).map(cleanPath));
    if (!repoEnv || !files.has(cleanPath(script.replace(/^\.\//, '')))) return no('The script is not a file on the default branch of a repository the engine runs, so it is not read.');
    scriptInfo = { repo, path: cleanPath(script), commit: repoEnv.commit ?? null };
    if (facts.script?.loss === true && !lossInfo) lossInfo = { kind: 'run a script that loses work', target: scriptInfo.path, line: lossLine('run a script that loses work', scriptInfo.path) };
    if (facts.script?.loss === true) { needs.add('undo'); reasons.push('The script is known to lose work; you are asked before it runs.'); }
  } else if (!loss && !listed(t)) {
    return no(`The program "${t.slice(0, 2).join(' ')}" is not on the list of reversible commands.`);
  }
  if (!loss && !script && (ASKS_INPUT.test(t[0]) || has(t, '-i', '--interactive') || (t[0] === 'git' && t[1] === 'commit' && !has(t, '-m', '--message', '--no-edit')))) return no('The command asks for input while it runs.');
  const blank = raw.match(BLANK);
  if (blank) { needs.add('file'); reasons.push(/file|path|dir/i.test(blank[0]) ? `It needs a file only you hold: ${blank[0]}.` : `A value is blank: ${blank[0]}.`); }
  const logins = signIn(t);
  for (const l of logins) { needs.add('sign-in'); reasons.push(`It needs a sign-in (${l.service}: ${l.right}).`); }
  needs.add(facts.machine && facts.machine !== env.self ? 'machine' : 'here');
  const place = strictest([...needs]);
  return { ...base, place, needs: [...needs], program: script && /^(\.|\/|~)/.test(t[0]) ? null : t[0], ...(scriptInfo ? { script: scriptInfo } : {}), ...(lossInfo ? { loss: lossInfo } : {}), reason: reasons.join(' ') || (needs.has('machine') ? 'It is on the reversible list and runs on another machine.' : 'It is on the reversible list and runs here.') };
}

// The result: { place, reason, machine, steps, runnable, faults, back }.
// `facts`: { machine, blanks, check, script: { repo, loss }, signIn: [{ service, right }] } from the build, checked here and never trusted.
// `env`: what the engine knows: { self, machines: { name: { on, reachable, programs, logins } }, repos: { name: { commit, files } }, enginePort }.
export function placeOf(commands, facts = {}, env = {}) {
  const list = (Array.isArray(commands) ? commands : []).map(c => String(c ?? '')).filter(c => c.trim());
  const f = facts && typeof facts === 'object' ? facts : {};
  const steps = list.map(c => one(c, f, env));
  // Facts only add: a claimed blank strengthens the place and nothing a fact says takes a need away.
  if (steps.length) {
    const fileBlank = Array.isArray(f.blanks) ? f.blanks.filter(b => typeof b === 'string' && b.trim()) : [];
    for (const s of steps) {
      if (s.place === 'nowhere') continue;
      for (const b of fileBlank) if (s.command.includes(b) && !s.needs.includes('file')) { s.needs.push('file'); s.reason += ` A value is blank: ${b}.`; }
      s.place = strictest(s.needs);
    }
  }
  const machine = typeof f.machine === 'string' && f.machine.trim() ? f.machine.trim() : (env.self ?? null);
  const faults = [];
  const m = env.machines?.[machine];
  const remote = machine && machine !== env.self;
  if (steps.length && steps.every(s => s.place === 'here' || s.place === 'machine' || s.place === 'sign-in' || s.place === 'file')) {
    if (remote || (machine && env.machines)) {
      if (!m) faults.push({ kind: 'machine-unknown', reason: `The machine "${machine}" is not one the engine knows.` });
      else {
        if (m.on === false) faults.push({ kind: 'machine-off', reason: `The machine "${machine}" is off.` });
        else if (m.reachable === false) faults.push({ kind: 'machine-unreachable', reason: `The machine "${machine}" is on but the engine cannot reach it.` });
        for (const s of steps) if (s.program && Array.isArray(m.programs) && !m.programs.includes(s.program)) faults.push({ kind: 'program-missing', reason: `The program "${s.program}" is not installed on "${machine}".` });
      }
    }
    for (const s of steps) {
      for (const need of s.needs) if (need === 'file') faults.push({ kind: 'blank', reason: 'A value is blank, and only you can fill it.' });
      for (const l of signInsOf(s.command)) {
        const have = m?.logins?.[l.service];
        if (!have || (l.right && Array.isArray(have) && !have.includes(l.right))) faults.push({ kind: 'login-right', reason: `The login for ${l.service} does not have the right this step needs.` });
      }
    }
    for (const g of Array.isArray(f.signIn) ? f.signIn : []) {
      const have = m?.logins?.[g?.service];
      if (g?.service && (!have || (g.right && Array.isArray(have) && !have.includes(g.right)))) faults.push({ kind: 'login-right', reason: `The login for ${g.service} does not have the right this step needs.` });
    }
  }
  const place = steps.length ? strictest(steps.map(s => s.place)) : 'nowhere';
  const back = steps.some(s => s.chain);
  const runnable = steps.length > 0 && (place === 'here' || place === 'machine') && faults.length === 0;
  const reason = !steps.length ? 'The question has no command.' : (steps.find(s => s.place === place)?.reason || '') + (runnable ? '' : faults.map(x => ` ${x.reason}`).join(''));
  const check = typeof f.check === 'string' && f.check.trim() ? (() => { const r = one(f.check, {}, env); return (r.place === 'here' || r.place === 'machine') ? { command: f.check.trim(), place: r.place } : null; })() : null;
  const losses = steps.map((s, index) => (s.needs.includes('undo') && s.loss ? { index, ...s.loss } : null)).filter(Boolean);
  return { place, reason: reason.trim(), machine, steps, runnable, faults, back, ...(losses.length ? { losses } : {}), ...(check ? { check } : {}) };
}

// The sign-ins a command needs, read from the command alone.
function signInsOf(command) { return signIn(words(command).filter(Boolean)); }
