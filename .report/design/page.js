(() => {
const P = new URLSearchParams(location.search), D = P.get('d') || 'a', S = P.get('s') || 'signin';
const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
const add = (p, ...k) => { k.forEach(c => c && p.appendChild(c)); return p; };
const btn = (t, c) => { const b = el('button', 'btn ' + (c || ''), t); b.type = 'button'; return b; };
const ph = (n) => { const s = el('div', 'skel'); for (let i = 0; i < n; i++) { const b = el('div', 'ph'); b.style.width = (88 - i * 17) + '%'; s.appendChild(b); } return s; };
const ticks = (a) => { const u = el('ul', 'ticks'); a.forEach(([t, c]) => u.appendChild(el('li', c, t))); return u; };
const live = (t, ok) => { const r = el('div', 'live'); r.appendChild(el('i', 'dot' + (ok ? ' ok' : ''))); r.appendChild(el('span', null, t)); return r; };
const checkRow = () => { const r = el('div', 'row'); r.appendChild(btn('Check now', 'sm')); r.appendChild(el('span', 'meta', 'Last checked 2:14 PM · next 2:19 PM · also when you come back to the app')); return r; };

const CONT = {
  signin: { title: 'Sign in to the Acme hosting account', lines: ['Outcome Factory started the login on this Mac and opened its page in your browser.'] },
  file: { title: 'Add the store signing file for the build', lines: ['Pick the file here. It goes straight to the build command.'] },
  password: { title: 'Unlock the build keychain', lines: ['Terminal is open on this Mac with the command typed.'] },
  elsewhere: { title: 'Turn on the payments webhook in the provider dashboard', lines: ['Do this in the dashboard. Outcome Factory checks it and closes this itself.'] },
  nocheck: { title: 'Print and sign the paper form', lines: ['Nothing here can check this step.'] },
  closed: { title: 'Turn on the payments webhook in the provider dashboard', lines: [] },
};
// the body of each state, for each direction
function body(d, s) {
  const x = el('div', 'x x' + d);
  const sign = () => { const b = el('div', 'box'); add(b, el('div', 'h', 'One-time code · copied to your clipboard'), el('div', 'code', 'WDJB-MJHT'), el('div', 'row', null)); b.lastChild.append(btn('Open the page again', 'sm'), btn('Copy code', 'sm')); return b; };
  const signChecks = () => ticks([['Login has the right you were asked for: deploy apps', 'n'], ['Nothing more was asked for than this card said', 'n']]);
  const file = () => { const b = el('div', 'drop'); add(b, el('div', 'lab', 'signing-key.p12'), el('div', 'meta', 'Not picked yet. Only the file name is kept on the card.')); const r = el('div', 'row'); r.append(btn('Choose a file', 'acc'), btn('Type a value instead', 'ghost sm')); b.appendChild(r); return b; };
  const fileNote = () => ticks([['Goes to the command’s input. Never written to disk or the board.', 'd'], ['A typed value is allowed only when it is not a secret.', 'd']]);
  const term = () => { const t = el('div', 'term'); const tb = el('div', 'tb'); add(tb, el('i'), el('i'), el('i')); const pre = el('pre'); pre.textContent = '% security unlock-keychain build.keychain-db '; pre.appendChild(el('span', 'cur')); add(t, tb, pre); return t; };
  const passNote = () => ticks([['Press Return in Terminal, then type the password there.', 'n'], ['Outcome Factory never asks for the password.', 'd'], ['The result comes from the command’s own exit and output.', 'd']]);
  const elseBox = () => { const b = el('div', 'box'); add(b, el('div', 'h', 'The check it runs · reads only'), el('div', 'mono', 'Payments: webhook endpoint is listed and enabled'), checkRow()); return b; };
  const closedBox = () => { const b = el('div', 'box'); add(b, el('div', 'h', 'Closed by itself at 2:19 PM'), el('div', 'mono', 'Check passed: webhook endpoint is listed and enabled'), ticks([['You did not need to answer.', 'd'], ['The ticket is ready again and starts when a slot is free.', 'd']])); const r = el('div', 'row'); r.appendChild(btn('Next question  j', 'acc')); b.appendChild(r); return b; };
  const doneBtn = () => { const r = el('div', 'row'); r.append(btn('I did this step', 'acc'), el('span', 'meta', 'No check can read this one, so you tell us.')); return r; };

  if (d === 'a') {
    const steps = [['Opened', 'd', 'The step opened on this Mac'], ['Waiting for you', s === 'closed' ? 'd' : 'n', null], ['Checking', s === 'closed' ? 'd' : 'f', null], ['Closed', s === 'closed' ? 'd' : 'f', null]];
    const t = el('div', 'track');
    const doing = { signin: sign(), file: file(), password: term(), elsewhere: elseBox(), nocheck: null, closed: closedBox() }[s];
    const sub = { signin: signChecks(), file: fileNote(), password: passNote(), elsewhere: null, nocheck: null, closed: null }[s];
    steps.forEach(([n, c, sm], i) => { const st = el('div', 'st ' + c); st.appendChild(el('b', null, n)); if (sm) st.appendChild(el('span', 'meta', sm)); if (i === 1 && s !== 'closed') { if (doing) st.appendChild(doing); if (sub) st.appendChild(sub); if (s === 'nocheck') st.appendChild(doneBtn()); } if (i === 2 && s !== 'closed') st.appendChild(el('span', 'meta', s === 'elsewhere' ? 'Runs when this opens, when you return to the app, and every 5 minutes' : s === 'nocheck' ? 'No check for this step' : 'Runs when you finish')); if (i === 3 && s === 'closed') { st.appendChild(el('span', 'meta', 'Closed by itself')); st.appendChild(doing); } t.appendChild(st); });
    x.appendChild(t);
  }
  if (d === 'b') {
    const band = el('div', 'band' + (s === 'closed' ? ' ok' : '')); band.appendChild(el('i', 'dot' + (s === 'closed' ? ' ok' : '')));
    const tx = el('div', 't'); tx.appendChild(document.createTextNode({ signin: 'Waiting for you to finish signing in', file: 'Waiting for the file', password: 'Waiting for the command in Terminal', elsewhere: 'Waiting for the step in the dashboard', nocheck: 'Waiting for your answer', closed: 'Closed by itself' }[s]));
    tx.appendChild(el('small', null, { signin: 'Opened 2:11 PM · checks the login when you are back', file: 'Opened 2:11 PM', password: 'Opened 2:11 PM · ends when the command exits', elsewhere: 'Checked 2:14 PM · next 2:19 PM', nocheck: 'No check can read this step', closed: '2:19 PM · the check passed' }[s]));
    band.appendChild(tx); if (s === 'elsewhere') band.appendChild(btn('Check now', 'sm')); x.appendChild(band);
    const big = el('div', 'big');
    if (s === 'signin') { add(big, el('div', 'h', 'Enter this code on the page'), el('div', 'code', 'WDJB-MJHT'), signChecks()); const r = el('div', 'row'); r.append(btn('Copy code', 'sm'), btn('Open the page again', 'sm ghost')); big.appendChild(r); }
    if (s === 'file') { add(big, el('div', 'h', 'Signing file'), el('div', 'fname', null)); big.lastChild.append(el('i'), document.createTextNode('signing-key.p12 · not picked')); big.appendChild(fileNote()); const r = el('div', 'row'); r.append(btn('Choose a file', 'acc')); big.appendChild(r); }
    if (s === 'password') { add(big, term(), passNote()); }
    if (s === 'elsewhere') { add(big, el('div', 'h', 'What it checks · reads only'), el('div', 'mono', 'Payments: webhook endpoint is listed and enabled'), ph(2)); }
    if (s === 'nocheck') { add(big, el('div', 'h', 'The step'), ph(3), doneBtn()); }
    if (s === 'closed') { add(big, el('div', 'mono', 'Check passed: webhook endpoint is listed and enabled'), ticks([['You did not need to answer.', 'd'], ['The ticket is ready again.', 'd']])); const r = el('div', 'row'); r.appendChild(btn('Next question  j', 'acc')); big.appendChild(r); }
    x.appendChild(big);
  }
  if (d === 'c') {
    const cols = el('div', 'cols'), me = el('div', 'col'), you = el('div', 'col you');
    me.appendChild(el('h3', null, 'Outcome Factory'));
    you.appendChild(el('h3', null, 'You'));
    const M = { signin: [['Started the login on this Mac', 'd'], ['Opened its page in your browser', 'd'], ['Copied the code', 'd'], ['Checks the right it got, and no more', 'n']], file: [['Opened the step', 'd'], ['Sends the file to the command', 'n'], ['Keeps no copy', 'n']], password: [['Opened Terminal, command typed', 'd'], ['Waits for the command to exit', 'n'], ['Never asks for the password', 'd']], elsewhere: [['Opened the step', 'd'], ['Checks: webhook is listed', 'n'], ['Again every 5 minutes', 'n']], nocheck: [['Opened the step', 'd'], ['Cannot check this one', 'n']], closed: [['Check passed at 2:19 PM', 'd'], ['Closed the question', 'd']] }[s];
    me.appendChild(ticks(M));
    if (s === 'signin') { add(you, el('div', 'h', 'Enter this code'), el('div', 'code', 'WDJB-MJHT'), el('div', 'meta', 'Already on your clipboard')); }
    if (s === 'file') { add(you, el('div', 'fname', null)); you.lastChild.append(el('i'), document.createTextNode('signing-key.p12')); const r = el('div', 'row'); r.append(btn('Choose a file', 'acc')); you.appendChild(r); }
    if (s === 'password') { add(you, el('div', 'h', 'In Terminal'), term()); }
    if (s === 'elsewhere') { add(you, ph(3), el('div', 'meta', 'Do it in the provider dashboard')); }
    if (s === 'nocheck') { add(you, ph(3), doneBtn()); }
    if (s === 'closed') { add(you, el('div', 'mono', 'Nothing left for you.'), (() => { const r = el('div', 'row'); r.appendChild(btn('Next question  j', 'acc')); return r; })()); }
    cols.append(me, you); x.appendChild(cols);
    if (s !== 'closed' && s !== 'nocheck' && s !== 'file' && s !== 'password') { const f = el('div', 'foot'); f.append(el('span', null, s === 'signin' ? 'Closes by itself when the login is right' : 'Last checked 2:14 PM · next 2:19 PM'), btn(s === 'signin' ? 'Open the page again' : 'Check now', 'sm')); x.appendChild(f); }
    else if (s === 'file' || s === 'password') { const f = el('div', 'foot'); f.append(el('span', null, 'Closes by itself when the step is done')); x.appendChild(f); }
  }
  return x;
}
const rail = [
  { kind: 'single', title: 'Which price per month?', outcome: 'Tally has 20 paying users', age: '1 h ago' },
  { kind: 'text', title: 'Turn on the payments webhook in the provider dashboard', outcome: 'Tally has 20 paying users', age: '2 h ago' },
  { kind: 'cap', title: 'Emails landed in spam twice. Keep going?', outcome: 'Ten sales calls a month', age: '3 h ago' },
];
const titles = { signin: 1, file: 1, password: 1, elsewhere: 1, nocheck: 1, closed: 1 };
const app = document.getElementById('app'); const shell = el('div', 'appui shell'); app.appendChild(shell);
const top = el('div', 'xtop'); add(top, el('span', 'xlogo', 'Outcome Factory'), el('a', 'xhide', 'Outcomes'), (() => { const a = el('a', null, 'Needs you'); a.setAttribute('aria-current', 'true'); return a; })(), el('a', 'xhide', 'Running'), el('span', 'sp'), el('span', 'pill warn hide', S === 'empty' ? '' : ''));
top.lastChild.remove(); shell.appendChild(top);
let page;
if (S === 'empty') {
  page = el('div', 'dec'); const nav = el('nav', 'rail inbox'); const hh = el('div', 'h'); hh.appendChild(el('span', 'f', 'Oldest first')); nav.appendChild(hh); nav.appendChild(el('div', 'f', 'Nothing is open.')); page.appendChild(nav);
  const pane = el('section', 'pane'), b = el('div', 'body'); b.style.gap = 'var(--s4)'; b.appendChild(el('h1', null, 'Nothing needs you')); b.lastChild.style.cssText = 'font:400 34px/1.1 "Instrument Serif",Georgia,serif;margin:0';
  b.appendChild(el('p', 'm', 'When a step is yours, such as a sign-in, a file or a password, it shows here. Outcome Factory opens it with you, waits, and closes it itself when it is done.'));
  const bx = el('div', 'x x' + D); const s0 = el('div', D === 'c' ? 'foot' : 'meta'); s0.textContent = 'Steps it closed by itself today: 0'; bx.appendChild(s0); b.appendChild(bx);
  pane.appendChild(b); page.appendChild(pane);
} else {
  const c = CONT[S];
  const q = AppUI.question({ kind: 'text', id: 'OF-61', title: c.title, lines: c.lines, rail: rail.map((r, i) => Object.assign({ current: i === 1, state: S === 'closed' && i === 1 ? 'answered' : 'open' }, r, i === 1 ? { title: c.title } : {})), pos: { n: 2, of: 3 } });
  page = q.el; const bodyEl = page.querySelector('.pane .body'); const f = bodyEl.querySelector('form'); f.replaceWith(body(D, S));
  if (S === 'closed') { const k = page.querySelector('.rail .it[aria-current] .k span'); }
}
if (matchMedia('(max-width:720px)').matches) { const m = el('div', 'xmob'); m.append(el('span', null, S === 'empty' ? 'No questions' : '2 of 3 open'), el('b', null, S === 'empty' ? '' : (S === 'closed' ? 'Closed by itself' : 'Waiting for you'))); shell.appendChild(m); shell.style.gridTemplateRows = 'var(--bar) auto minmax(0,1fr)'; }
shell.appendChild(page);
})();
