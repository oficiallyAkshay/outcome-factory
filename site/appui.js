/* AppUI: the real Outcome Factory app interface, as DOM builders for the website's scenes.
 * Lifted from the app's own source (web/card.js, graph.js, view.js, logic.js, lanes.js) and its CSS (appui.css).
 * Plain script, no dependencies. Every element carries the app's own class names; styles live in appui.css under `.appui`.
 *
 * USE: put class "appui" on the stage element (or AppUI.host(child)); builders return an element or { el, ...methods }.
 *      Everything works inside a CSS-scaled parent (all geometry is in unscaled px). No innerHTML anywhere.
 *
 * STATE NAMES (the app's own letters; the word aliases in brackets are accepted everywhere a state is taken)
 *   ticket cell (oc-tk):  d done [done]  r running [running]  y waits on your answer [asks, question, waiting]
 *                         g waits on a merge or a check [merge, held]  x failed [failed, stopped]  o to do [todo, open, ready, new]
 *                         A ticket is a state string or { state, place (order number on a to-do cell), fy (for-you dot), asked }.
 *   rail cell (.c, ticket node / rows / lists): d done  r running (travelling light)  p marked in progress, no run  q needs you (blue ?)  x failed  n not started
 *   done-when line in a graph card:  { text, met, tickets:[ticket...], loose }
 *        no tickets + met false -> "No ticket yet";  no tickets + met true -> "Met at review";  tickets -> the cells;  loose -> italic row ("Not tied to a line")
 *   done-when line in the detail list: state 'met' ("Met") | 'gap' ("Not met", or "n of m" with tickets) | 'watch' ("Watched")
 *   node stage (setStage): 'open' (to do) | 'working' [live, running] | 'waiting' (a question holds it) | 'done' | 'failed' [stopped] | 'held'
 *   badge kinds (setBadge): 'review' ("Checking the done-when lines", animated infinity icon) | 'failed' ("A run failed") | 'paused' ("Paused") | null
 *   question kinds: 'single' (Pick one) | 'multi' (Pick several) | 'links' (pick several, each option opens a link) | 'text' (Answer, no options)
 *                   | 'compare' (single + before/after picture) | 'video' (single + video) | 'screen' (Approve / Remove the lines / Refuse)
 *                   | 'cap' (Go on / Stop).  Any kind may carry commands:[...] (copy blocks), context, files:[{name,href,image}].
 *
 * API
 *   AppUI.host(child, {width,height}) -> div.appui wrapping child.     AppUI.stage(el) -> el with class appui added.
 *   AppUI.icon(name, size=16) -> svg.   names: 'chevron-down' 'chevron-left' 'x' 'check' 'message-circle-question-mark' 'inbox' 'tick'
 *   AppUI.cell(ticket) -> .oc-tk element.      AppUI.railCell(state) -> i.c element (states d r p q x n).
 *   AppUI.canvas({width,height,view}) -> cv:                      (width/height: number px or CSS string, default 100%)
 *       cv.el (div.appui > .graph.home > .gbody > .gcanvas), cv.box (.gcanvas), cv.world (.gworld), cv.svg (.gwires)
 *       cv.add(node, x, y) -> node      node = builder result or element; x,y are world px (sets left/top)
 *       cv.move(node, x, y, ms)         cv.setView({x,y,k}, ms=0)   pan/zoom by CSS transform, eased; the dot grid follows
 *       cv.wire(from, to, {kind:'plain'|'start'|'xws', draw:ms}) -> {el, remove(), draw(ms)}   the app's curve (see FACTS)
 *       cv.redraw()                     recompute every wire (and the question wire) from node left/top/width
 *       cv.focus(node|null)             hover look: lit node + wires + neighbours, the rest dims
 *       cv.lane({id, values, slots, used, y, h, width, catchAll, alt}) -> {band, head, setUsed(n)}   workstream row band with its label
 *       cv.askNode(node, questionEl, {dx=70}) -> {el, close()}   the question box beside a node, ask wire, the rest dims
 *       cv.toolbar({title, bits:[...], needs, workstream:{label,count}}) -> {title, bar, setBits(a), setNeeds(n), setZoom(pct), setNumbers(b)}
 *       cv.minimap(true|false)          the corner minimap of every node and the view box
 *       cv.setOrderNumbers(bool)        the "Order numbers" switch: numbers on to-do cells (kit rule, off = font-size 0 as the app)
 *       cv.nodes -> array of added nodes
 *   AppUI.outcomeNode({id,title,width=420,stage,lines:[line],tickets:[ticket],kids:[kid],badge,badgeText,question,running,reached,open,compact,fy,x,y}) -> n:
 *       n.el (div.gn.outcome.ocn), n.oc (div.oc), n.portY (20), n.id
 *       n.setLine(i, 'none'|'met'|[tickets]|{text,met,tickets,loose})     n.addLine(text, state?) -> index
 *       n.setLineTicket(i, j, state)    n.addLineTicket(i, state)
 *       n.setTickets([ticket...])       n.addTicket(state) -> index    n.setTicket(i, state)   (the "Not tied to a line" row; "Tickets" when no lines)
 *       n.setKids([{id,title,run,q,mg,x,done,holds,rev}])   child outcome rows: a compound outcome (plates behind, one row per child outcome)
 *       n.setBadge(kind|null, text?)    n.setQuestionPill(count)   ("1 question" / "N questions", amber, right-most)
 *       n.setReviewStep(text)           the review badge's live step text (flips in)
 *       n.setRunning(bool)              accent border, lines open (the app's .run)     n.setOpen(bool)  lines open without run (the app opens them on hover)
 *       n.setReached(bool|text)         the dimmed done card: "Reached 2 h ago", grey check; lines shut until open
 *       n.setStage(stage)  n.setSelected(bool)  n.setPaused(bool)  n.setCompact(bool)  n.setTitle(t)  n.setFor('you'|'findings'|null)
 *       (setters rebuild the card's rows; a changed row or badge gets a short pop, none under reduced motion)
 *   AppUI.ticketCard({id,title,state,stage,tag,meta,mini,width=212,as}) -> t   graph ticket node; as:'row' gives the running-list row (right: '21 min', job)
 *       t.el   t.setState('d'|'r'|'p'|'q'|'x'|'n')   t.setTitle(s)   t.setMeta(s)   t.portY (13)
 *   AppUI.group({label,count,working,width=132}) -> g    workstream root chip ("GAMES") or, with count, the dashed portal chip ("APPS 1")
 *       g.el  g.setCount(n)  g.setWorking(bool)  g.setLabel(s)  g.portY (13)
 *   AppUI.doneWhenList({lines,ongoing}) -> d   the detail view's "Done when  2 of 4 met" checklist
 *       line: {text, state:'met'|'gap'|'watch', value:'54 fps', target:'60', unit:' fps', note, detail, open, word, tickets:[{id,title,state,word}]}
 *       d.el  d.setLine(i, {state,word,value,note,open,...})  d.setOpen(i,bool)  d.refresh()
 *   AppUI.needsPanel({count,kinds:[['Pick one',1]],oldest:'3 h',held}) -> p   the amber "1 thing needs you" panel;  p.el  p.set({count,kinds,oldest,held})
 *   AppUI.question({kind,as:'page'|'node',id,title,lines,context,commands,choices,suggestion,picks,note,pos,rail,files,media,send,why}) -> q
 *       choices: [{label, detail, pros:[], cons:[], url, image}] or strings.  suggestion: key ('A'), index, or label (gets the Suggested tag, listed first).
 *       as 'page' = the Needs page pane (optional rail:[questionItem opts] adds the left list); as 'node' = the box the graph opens beside a card.
 *       q.el  q.pick(key|label|index|[...])  q.setNote(text)  q.showNote()  q.pressSend()  q.selectAll(bool)
 *       q.answer(value, {status:'pending'|'ready'|'running'|'done'})   swaps the pane to the answered view ("You answered" + the words)
 *       q.kindLabel ("Pick one", "Pick several", "Answer")
 *   AppUI.questionItem({kind,title,age,outcome,state:'open'|'sent'|'answered',current}) -> {el, setState(s), setCurrent(b)}   the left-hand list item
 *   AppUI.toolbar({...}) same as cv.toolbar, standalone (position it yourself: .gfloat is position:absolute).
 *   AppUI.windowStrip({title}) -> {el, title, setTitle(t)}   the app window's top strip (index.html header.tb in the Mac window)
 *   AppUI.goalInput({label, step, prompt, send}) -> {el, field, button}   the new outcome page's first box (view.js .nw, form.nw-say.first);
 *       field is the text box (a p, so a scene can type into it), button the send button (disabled until there is text)
 *   AppUI.addWork({title, where, ideasLabel, ideas, pick, submit}) -> {el, field, typed, ideas, submit}   view.js addWorkHtml, the add box
 *   AppUI.coach(text) -> {el, set(text)}   a pointer to the next step, drawn as the app's tip (card.css .oc-tip); position el yourself
 *
 * FACTS (from the app source, for scene authors)
 *   node width: outcome 420, ticket 212, start/portal chip 132 (graph.js CARD).  Ports: out at (x+w, y+20) for outcome cards, (x+w, y+13) for chips and tickets; in at (x, y+20).
 *   wire: cubic  M x1 y1 C x1+c y1 x2-c y2 x2 y2  with c = max(50, |x2-x1|/2); 1.2px stroke var(--line2), no dash, no arrow (graph.js curveD, graph.css last rule).
 *   a node shows its port dots only with class pi (wire in) / po (wire out); cv.wire sets them.
 *   canvas dots: 18px grid scaled by zoom, moved with the pan (graph.js apply()).
 */
(function () {
  'use strict';
  var SVGNS = 'http://www.w3.org/2000/svg';

  // ---- tiny DOM helpers (createElement / textContent only) -------------------------------------------------------
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function svg(tag, attrs, kids) {
    var e = document.createElementNS(SVGNS, tag);
    for (var k in attrs || {}) e.setAttribute(k, attrs[k]);
    (kids || []).forEach(function (c) { e.appendChild(c); });
    return e;
  }
  function clear(e) { while (e.firstChild) e.removeChild(e.firstChild); return e; }
  function node(x) { return x && x.el ? x.el : x; }
  var uid = 0;
  var reduce = function () { return !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches); };
  var pop = function (e) { if (e && !reduce()) { e.classList.remove('appui-flash'); void e.offsetWidth; e.classList.add('appui-flash'); } };

  // ---- icons (lucide 1.89 paths, copied from the app's vendor/lucide/icons.js; plus the app's own glyphs) -------------
  var ICONS = {
    'chevron-down': [['path', { d: 'm6 9 6 6 6-6' }]],
    'chevron-left': [['path', { d: 'm15 18-6-6 6-6' }]],
    'x': [['path', { d: 'M18 6 6 18' }], ['path', { d: 'm6 6 12 12' }]],
    'check': [['path', { d: 'M20 6 9 17l-5-5' }]],
    'message-circle-question-mark': [['path', { d: 'M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719' }], ['path', { d: 'M9 9.5a3 2.5 0 0 1 6 0c0 2-2 2-3 3.5' }], ['path', { d: 'M12 17h.01' }]]
  };
  function icon(name, size) {
    size = size || 16;
    if (name === 'tick') return svg('svg', { viewBox: '0 0 24 24' }, [svg('path', { d: 'M20 6 9 17l-5-5' })]); // card.js CHECK: sized and stroked by the host rule
    if (name === 'inbox') { // card.js INBOX (the "Findings to you" chip)
      return svg('svg', { 'class': 'fyi', viewBox: '0 0 16 16', width: 11, height: 11, 'aria-hidden': 'true' }, [svg('path', { d: 'M2 9.5l2-6h8l2 6v3H2z M2 9.5h3.5l1 1.5h3l1-1.5H14', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linejoin': 'round' })]);
    }
    var s = svg('svg', { 'class': 'ico', width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    (ICONS[name] || []).forEach(function (p) { s.appendChild(svg(p[0], p[1])); });
    return s;
  }

  // ---- ticket cells ---------------------------------------------------------------------------------------------
  var ALIAS = { done: 'd', running: 'r', asks: 'y', question: 'y', waiting: 'y', merge: 'g', held: 'g', failed: 'x', stopped: 'x', todo: 'o', open: 'o', ready: 'o', 'new': 'o' };
  var norm = function (s) { return ALIAS[s] || s || 'o'; };
  var ORDER = { r: 0, y: 1, x: 2, g: 3, o: 4, d: 5 };
  var MAXC = 5;
  function spec(t) { return typeof t === 'string' ? { state: norm(t) } : Object.assign({}, t, { state: norm(t.state) }); }

  // The one cell, as card.js cellHtml: d done, r running, y waits on you, g waits on a merge, x failed, o to do (numbered).
  function cell(t) {
    t = spec(t);
    var c = t.state;
    var e = el(c === 'd' ? 'span' : 'a', 'oc-tk ' + c + (t.asked ? ' asked' : '') + (t.fy && c === 'o' ? ' own' : '') + (c === 'o' && t.place >= 100 && !t.fy ? ' n3' : ''));
    if (t.fy && c === 'o') e.appendChild(el('i', 'od'));
    else if (c === 'o' && t.place) e.textContent = String(t.place);
    return e;
  }
  // The fold of a line's cells (card.js cellsHtml): what is not done first (at most 5), +N for the rest, done cells as one "N done" chip.
  function cellsFor(all) {
    var cs = all.map(spec).sort(function (a, b) { return (ORDER[a.state] == null ? 4 : ORDER[a.state]) - (ORDER[b.state] == null ? 4 : ORDER[b.state]); });
    var open = cs.filter(function (c) { return c.state !== 'd'; }), done = cs.filter(function (c) { return c.state === 'd'; });
    var out = [];
    var doneChip = function (n) { var m = el('span', 'oc-tk more done'); m.appendChild(icon('tick')); m.appendChild(document.createTextNode(String(n))); return m; };
    if (!open.length) { if (cs.length <= MAXC + 1) return cs.map(cell); return [doneChip(cs.length)]; }
    var show = open.slice(0, MAXC + 1 === open.length ? open.length : MAXC), hidden = open.length - show.length;
    show.forEach(function (c) { out.push(cell(c)); });
    if (hidden) out.push(el('span', 'oc-tk more', '+' + hidden));
    if (done.length) out.push(doneChip(done.length));
    return out;
  }
  // Rail cell (app.css .c): square progress cell. r carries the travelling light (cells.js trace()).
  function railCell(state) {
    var c = el('i', 'c ' + state);
    if (state === 'r') c.appendChild(svg('svg', { 'class': 'trace', 'aria-hidden': 'true' }, [svg('rect', { pathLength: 100 })]));
    return c;
  }
  var railOf = function (s) { s = norm(s); return { d: 'd', r: 'r', y: 'q', g: 'p', x: 'x', o: 'n', p: 'p', q: 'q', n: 'n' }[s] || 'n'; };

  // ---- the review badge's looping icon (card.js: a pen line round an infinity sign, drawn on a canvas) ----------------
  var K = { speed: 2.1, len: 0.85, weight: 1.3, fade: 1 }, S = new WeakMap(), loopOn = false, lastT = 0, TAU = 6.283185307;
  function startLoop() {
    if (loopOn) return;
    loopOn = true;
    var tick = function (now) {
      var cs = document.querySelectorAll('canvas.oc-anim');
      if (!cs.length) { loopOn = false; lastT = 0; return; }
      var dt = reduce() ? 0 : Math.min(0.05, lastT ? (now - lastT) / 1000 : 0.016); lastT = now;
      for (var i = 0; i < cs.length; i++) drawInfinity(cs[i], dt);
      if (reduce()) { loopOn = false; lastT = 0; return; } // reduced motion: the icon is drawn once, still, and no loop runs
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  function drawInfinity(c, dt) {
    var pt = function (ph) { var d = 1 + Math.pow(Math.sin(ph), 2); return [0.92 * Math.cos(ph) / d, 0.92 * Math.sin(ph) * Math.cos(ph) / d, 1]; };
    var step = 0.008 * TAU / 2.4 * K.speed, keep = Math.max(4, Math.round(K.len * 2.4 / K.speed / 0.008));
    var p = S.get(c), i;
    if (!p) { var ph0 = reduce() ? 0.9 : Math.random() * TAU, pts0 = []; for (var j = 0; j < keep; j++) pts0.push(pt(ph0 - (keep - j) * step)); p = { ph: ph0, pts: pts0 }; S.set(c, p); }
    var n = Math.max(1, Math.round(dt / 0.008));
    if (dt > 0) for (i = 0; i < n; i++) { p.ph += (dt / n) * TAU / 2.4 * K.speed; p.pts.push(pt(p.ph)); }
    if (p.pts.length > keep) p.pts.splice(0, p.pts.length - keep);
    var px = c.clientWidth || 23, W = Math.round(px * 2);
    if (c.width !== W) c.width = c.height = W;
    var col = getComputedStyle(c).getPropertyValue('--acc').trim() || getComputedStyle(document.documentElement).getPropertyValue('--of-amber').trim();
    var g = c.getContext('2d'), m = W * 0.46;
    g.clearRect(0, 0, W, W); g.strokeStyle = col; g.lineCap = 'round'; g.lineJoin = 'round';
    for (i = 1; i < p.pts.length; i++) {
      var a = p.pts[i - 1], b = p.pts[i], z = b[2] == null ? 1 : b[2], near = 0.55 + 0.45 * z;
      g.globalAlpha = (1 - K.fade * (1 - i / p.pts.length)) * Math.max(0.18, near);
      g.lineWidth = K.weight * W / px * (0.7 + 0.5 * Math.max(0, z));
      g.beginPath(); g.moveTo(W / 2 + a[0] * m, W / 2 + a[1] * m); g.lineTo(W / 2 + b[0] * m, W / 2 + b[1] * m); g.stroke();
    }
    g.globalAlpha = 1;
  }
  function anim(cls) { var c = el('canvas', 'oc-anim' + (cls ? ' ' + cls : '')); c.setAttribute('aria-hidden', 'true'); startLoop(); return c; }

  // ---- outcome node (card.js cardHtml inside graph.js's .gn wrapper) ----------------------------------------------
  var STAGE_CLASS = { live: 'working', running: 'working', working: 'working', stopped: 'failed', failed: 'failed', waiting: 'waiting', done: 'done', held: 'held', open: 'open', ready: 'open', 'new': 'open' };
  var BADGE = { review: 'Checking the done-when lines', failed: 'A run failed', paused: 'Paused' };
  var NONE_TIP = "No ticket works on this line. When the outcome's other work is done, its review checks the line and files a ticket if it is not met.";

  function outcomeNode(o) {
    o = o || {};
    var st = {
      id: o.id || 'OF-1', title: o.title || '', lines: [], loose: (o.tickets || []).slice(), kids: o.kids || null,
      badge: o.badge || null, badgeText: o.badgeText || null, asks: o.question || 0, running: !!o.running, reached: o.reached || false,
      open: !!o.open, paused: !!o.paused, compact: !!o.compact, fy: o.fy || null, stage: o.stage || 'open'
    };
    var n = { id: st.id, portY: 20 };
    var wrap = el('div', 'gn outcome open ocn');
    wrap.style.width = (o.width || 420) + 'px';
    wrap.dataset.id = 'o:' + st.id;
    wrap.appendChild(el('i', 'port in')); wrap.appendChild(el('i', 'port out'));
    var oc = el('div', 'oc'); wrap.appendChild(oc);
    if (o.x != null) { wrap.style.left = o.x + 'px'; wrap.style.top = (o.y || 0) + 'px'; }
    n.el = wrap; n.oc = oc;

    function lineOf(l) {
      if (typeof l === 'string') l = { text: l };
      var met = l.met != null ? !!l.met : l.state === 'met';
      return { text: l.text || '', met: met, tickets: (l.tickets || []).slice(), loose: !!l.loose };
    }
    (o.lines || []).forEach(function (l) { st.lines.push(lineOf(l)); });
    function rowEl(l) {
      var r = el('div', 'oc-row' + (l.met ? ' m' : '') + (l.loose ? ' loose' : ''));
      r.appendChild(el('span', 'lb', l.text));
      var tks = el('span', 'tks');
      if (l.tickets.length) cellsFor(l.tickets).forEach(function (c) { tks.appendChild(c); });
      else { var none = el('span', 'oc-none', l.met ? 'Met at review' : 'No ticket yet'); none.title = NONE_TIP; tks.appendChild(none); }
      r.appendChild(tks);
      return r;
    }
    function kidEl(k) {
      var a = el('div', 'oc-kid' + (k.done ? ' all' : '') + (k.holds ? ' holds' : ''));
      a.appendChild(el('span', 'kt', k.title || k.id));
      if (k.rev) { var c = anim('kq rv'); c.setAttribute('role', 'img'); c.setAttribute('aria-label', 'Review running'); a.appendChild(c); }
      if (k.x) a.appendChild(el('span', 'kq x', 'Failed'));
      if (k.mg) { var mg = el('span', 'kq mg'); mg.setAttribute('role', 'img'); mg.title = 'Merging on GitHub'; mg.setAttribute('aria-label', 'Merging on GitHub'); a.appendChild(mg); }
      if (k.q) a.appendChild(el('span', 'kq qn', k.q + ' Q'));
      if (k.done) { var d = el('span', 'kdone'); d.appendChild(icon('tick')); a.appendChild(d); }
      else if (k.run) a.appendChild(el('i', 'oc-tk r kmark', String(k.run)));
      return a;
    }
    // The loose row holds the tickets no line names. With lines it reads "Not tied to a line", without, "Tickets".
    function allLines() {
      var ls = st.lines.slice();
      if (st.loose.length) ls.push({ text: st.lines.length ? 'Not tied to a line' : 'Tickets', met: false, tickets: st.loose, loose: !!st.lines.length });
      return ls;
    }
    function render() {
      clear(oc);
      var ls = allLines();
      if (st.reached) {
        oc.className = 'oc done' + (st.open ? ' open' : '');
        var cardD = el('div', 'oc-card'), hd = el('div', 'oc-hd');
        hd.appendChild(el('div', 'oc-id', st.id)); hd.appendChild(el('div', 'oc-tt', st.title));
        hd.appendChild(el('div', 'oc-when', typeof st.reached === 'string' ? st.reached : 'Reached 2 h ago'));
        var chk = el('span', 'chk'); chk.appendChild(icon('tick')); hd.appendChild(chk); cardD.appendChild(hd);
        if (ls.length || st.kids) {
          var body = el('div', 'oc-rows' + (st.kids ? ' kids' : ''));
          if (st.kids) st.kids.forEach(function (k) { body.appendChild(kidEl(k)); });
          ls.forEach(function (l) { body.appendChild(rowEl({ text: l.text, met: true, tickets: l.tickets, loose: l.loose })); });
          cardD.appendChild(body);
        }
        oc.appendChild(cardD);
        return;
      }
      var bs = [];
      if (st.asks) bs.push(el('a', 'oc-badge you', st.asks + ' question' + (st.asks === 1 ? '' : 's')));
      if (st.badge === 'failed') bs.push(el('div', 'oc-badge bad', BADGE.failed));
      if (st.paused || st.badge === 'paused') bs.push(el('div', 'oc-badge paused', BADGE.paused));
      var review = st.badge === 'review';
      if (review) {
        var rev = el('div', 'oc-badge rev'); rev.tabIndex = 0;
        rev.appendChild(anim('')); rev.appendChild(el('span', null, st.badgeText || BADGE.review));
        bs.push(rev);
      }
      oc.className = 'oc' + (st.paused ? ' paused' : '') + (st.running ? ' run' : '') + (st.kids ? ' holds' : '') + (bs.length ? ' has-badge' : '') + (review ? ' review' : '') + (st.open ? ' open' : '') + (st.compact ? ' compact' : '');
      if (bs.length) { var bw = el('div', 'oc-badges'); bs.forEach(function (b) { bw.appendChild(b); }); oc.appendChild(bw); }
      var card = el('div', 'oc-card'), hd2 = el('div', 'oc-hd');
      hd2.appendChild(el('div', 'oc-id', st.id)); hd2.appendChild(el('div', 'oc-tt', st.title));
      if (st.fy) { var fy = el('b', 'fy ' + (st.fy === 'findings' ? 'f' : 'y')); if (st.fy === 'findings') fy.appendChild(icon('inbox')); fy.appendChild(document.createTextNode(st.fy === 'findings' ? 'Findings to you' : 'For you')); hd2.appendChild(fy); }
      card.appendChild(hd2);
      var ln = ls.map(rowEl);
      if (st.kids) {
        var kr = el('div', 'oc-rows kids'); st.kids.forEach(function (k) { kr.appendChild(kidEl(k)); }); card.appendChild(kr);
        if (ln.length) { var lr = el('div', 'oc-rows oc-lines'); ln.forEach(function (r) { lr.appendChild(r); }); card.appendChild(lr); }
      } else if (ln.length) { var rr = el('div', 'oc-rows'); ln.forEach(function (r) { rr.appendChild(r); }); card.appendChild(rr); }
      oc.appendChild(card);
    }
    function applyStage() {
      var c = STAGE_CLASS[st.stage] || 'open';
      if (st.asks && c === 'open') c = 'waiting';
      var keep = (wrap.className.match(/\b(sel|lit|pi|po|focus|oc-keep)\b/g) || []).join(' ');
      wrap.className = 'gn outcome ' + c + (st.stage === 'live' || st.stage === 'running' || st.running ? ' live' : '') + ' ocn' + (keep ? ' ' + keep : '');
    }

    n.setLine = function (i, v) {
      var l = st.lines[i]; if (!l) return n;
      if (v === 'none') { l.met = false; l.tickets = []; }
      else if (v === 'met') { l.met = true; l.tickets = []; }
      else if (Array.isArray(v)) l.tickets = v.slice();
      else if (v && typeof v === 'object') { if (v.text != null) l.text = v.text; if (v.met != null) l.met = !!v.met; if (v.tickets) l.tickets = v.tickets.slice(); if (v.loose != null) l.loose = !!v.loose; }
      render(); pop(oc.querySelectorAll('.oc-row')[i]); return n;
    };
    n.addLine = function (text, v) { st.lines.push(lineOf({ text: text })); var i = st.lines.length - 1; if (v) n.setLine(i, v); else { render(); pop(oc.querySelectorAll('.oc-row')[i]); } return i; };
    n.setLineTicket = function (i, j, s) { var l = st.lines[i]; if (!l || !l.tickets[j]) return n; l.tickets[j] = typeof s === 'string' ? s : Object.assign({}, spec(l.tickets[j]), s); render(); return n; };
    n.addLineTicket = function (i, s) { var l = st.lines[i]; if (!l) return n; l.tickets.push(s); render(); return n; };
    n.setTickets = function (list) { st.loose = (list || []).slice(); render(); return n; };
    n.addTicket = function (s) { st.loose.push(s); render(); return st.loose.length - 1; };
    n.setTicket = function (i, s) { if (!st.loose[i]) return n; st.loose[i] = typeof s === 'string' ? s : Object.assign({}, spec(st.loose[i]), s); render(); return n; };
    n.setKids = function (k) { st.kids = k && k.length ? k.slice() : null; render(); return n; };
    n.setBadge = function (kind, text) { st.badge = kind || null; st.badgeText = text || null; render(); pop(oc.querySelector('.oc-badge.rev, .oc-badge.bad, .oc-badge.paused')); return n; };
    n.setQuestionPill = function (c) { st.asks = c || 0; render(); applyStage(); pop(oc.querySelector('.oc-badge.you')); return n; };
    n.setReviewStep = function (text) {
      st.badgeText = text;
      var sp = oc.querySelector('.oc-badge.rev > span');
      if (sp) { sp.textContent = text; if (!reduce()) { sp.classList.remove('flip'); void sp.offsetWidth; sp.classList.add('flip'); } }
      return n;
    };
    n.setRunning = function (b) { st.running = !!b; render(); applyStage(); return n; };
    n.setOpen = function (b) { st.open = !!b; oc.classList.toggle('open', !!b); return n; };
    n.setReached = function (v) { st.reached = v || false; render(); return n; };
    n.setStage = function (s) { st.stage = s; applyStage(); return n; };
    n.setSelected = function (b) { wrap.classList.toggle('sel', !!b); return n; };
    n.setPaused = function (b) { st.paused = !!b; render(); return n; };
    n.setCompact = function (b) { st.compact = !!b; oc.classList.toggle('compact', !!b); return n; };
    n.setTitle = function (t) { st.title = t; var e = oc.querySelector('.oc-tt'); if (e) e.textContent = t; return n; };
    n.setFor = function (v) { st.fy = v; render(); return n; };
    n.state = st;
    render(); applyStage();
    return n;
  }

  // ---- ticket card (graph.js cardHtml, ticket kind) and the running-list row (view.js runRow) ---------------------------
  var TSTAGE = { d: 'done', r: 'working', p: 'working', q: 'waiting', x: 'failed', n: 'open' };
  function ticketCard(o) {
    o = o || {};
    var s = o.state || ({ done: 'd', live: 'r', running: 'p', waiting: 'q', stopped: 'x', open: 'n' }[o.stage]) || 'n';
    if (o.as === 'row') {
      var a = el('a', 'rr ' + s + (o.right ? '' : ' nt'));
      a.appendChild(railCell(s));
      var rt = el('span', 'rt'); rt.appendChild(el('span', 'rn', o.title || '')); rt.appendChild(el('span', 'k', [o.id, o.job].filter(Boolean).join(' · '))); a.appendChild(rt);
      if (o.right) a.appendChild(el('span', 'rd', o.right));
      return { el: a, portY: 13, setState: function (v) { v = railOf(v); a.replaceChild(railCell(v), a.querySelector('.c')); a.className = 'rr ' + v + (o.right ? '' : ' nt'); } };
    }
    var t = { portY: 13 };
    var wrap = el('div', 'gn ticket ' + (TSTAGE[s] || 'open') + (o.mini ? ' mini' : '') + (s === 'r' ? ' live' : ''));
    wrap.style.width = (o.width || 212) + 'px';
    wrap.appendChild(el('i', 'port in')); wrap.appendChild(el('i', 'port out'));
    var nh = el('div', 'nh'); nh.appendChild(el('span', 'ni', o.id || 'OF-1'));
    if (o.tag) nh.appendChild(el('span', 'tk', o.tag));
    var cellHolder = railCell(s); nh.appendChild(cellHolder); wrap.appendChild(nh);
    var nb = el('div', 'nb'), tt = el('div', 'tt', o.title || ''); nb.appendChild(tt);
    var ts = null;
    if (o.meta) { ts = el('div', 'ts'); ts.appendChild(el('span', null, o.meta)); nb.appendChild(ts); }
    wrap.appendChild(nb);
    if (o.x != null) { wrap.style.left = o.x + 'px'; wrap.style.top = (o.y || 0) + 'px'; }
    t.el = wrap;
    t.setState = function (v) {
      v = railOf(v); var nc = railCell(v); nh.replaceChild(nc, cellHolder); cellHolder = nc;
      wrap.className = wrap.className.replace(/\b(done|working|waiting|failed|open|live)\b/g, '').replace(/\s+/g, ' ').trim() + ' ' + (TSTAGE[v] || 'open') + (v === 'r' ? ' live' : '');
      pop(nc); return t;
    };
    t.setTitle = function (v) { tt.textContent = v; return t; };
    t.setMeta = function (v) { if (!ts) { ts = el('div', 'ts'); nb.appendChild(ts); } clear(ts); ts.appendChild(el('span', null, v)); return t; };
    return t;
  }

  // ---- workstream chip (graph.js: start node and portal) -----------------------------------------------------------
  function group(o) {
    o = o || {};
    var g = { portY: 13 };
    var w = el('div', 'gn start' + (o.count != null ? ' portal' : '') + (o.working ? ' working' : '') + ' po');
    w.style.width = (o.width || 132) + 'px';
    w.appendChild(el('i', 'port out'));
    var lab = el('span', null, o.label || 'Start'); w.appendChild(lab);
    var pn = null;
    if (o.count != null) { pn = el('b', 'pn', String(o.count)); w.appendChild(pn); }
    if (o.x != null) { w.style.left = o.x + 'px'; w.style.top = (o.y || 0) + 'px'; }
    g.el = w;
    g.setCount = function (c) { if (!pn) { pn = el('b', 'pn'); w.appendChild(pn); w.classList.add('portal'); } pn.textContent = String(c); pop(pn); return g; };
    g.setWorking = function (b) { w.classList.toggle('working', !!b); return g; };
    g.setLabel = function (t) { lab.textContent = t; return g; };
    return g;
  }

  // ---- done-when checklist (view.js lineCards) --------------------------------------------------------------------
  function doneWhenList(o) {
    o = o || {};
    var lines = (o.lines || []).map(function (l) { return Object.assign({ state: 'gap', tickets: [] }, l); });
    var d = {}, sec = el('section', 'sec'), lab = el('div', 'lab'), cnt = el('span'), list = el('div', 'dwl');
    lab.appendChild(el('span', null, o.ongoing ? 'Kept true when' : 'Done when')); lab.appendChild(document.createTextNode(' ')); lab.appendChild(cnt);
    lab.firstChild.style.cssText = 'color:inherit;font-weight:inherit;font-size:inherit'; // the app's `.lab span` is the quiet count; the title is plain text there
    sec.appendChild(lab); sec.appendChild(list);
    var doneCount = function (l) { return (l.tickets || []).filter(function (k) { return norm(k.state) === 'd'; }).length; };
    var wordOf = function (l) {
      if (l.word) return l.word;
      var rel = l.tickets || [];
      return o.ongoing ? (l.state === 'met' ? 'Holding' : 'Slipped') : l.state === 'met' ? 'Met' : l.state === 'watch' ? 'Watched' : rel.length ? doneCount(l) + ' of ' + rel.length : 'Not met';
    };
    var sayOf = function (l) {
      if (l.note != null) return l.note;
      var rel = l.tickets || [];
      if (l.state === 'met') return rel.length ? '' : 'Marked met on the outcome.';
      if (l.state === 'watch') return '';
      return rel.length && doneCount(l) === rel.length ? 'Its tickets are done. The line itself is not checked yet.' : rel.length ? '' : 'No ticket works on this line yet.';
    };
    var firstOpen = function () { return lines.findIndex(function (x) { return x.state !== 'met'; }); };
    function lineEl(l, i) {
      var det = el('details', 'dw ' + l.state);
      if (l.open != null ? l.open : (l.state !== 'met' && i === firstOpen())) det.open = true;
      var sum = el('summary'), tick = el('span', 'tick'); tick.setAttribute('aria-hidden', 'true'); sum.appendChild(tick);
      sum.appendChild(el('span', 'dw-x', l.text));
      if (l.value) { var v = el('span', 'val', l.value); if (l.target != null) { v.appendChild(document.createTextNode(' ')); v.appendChild(el('span', null, 'of ' + l.target + (l.unit || ''))); } sum.appendChild(v); }
      sum.appendChild(el('span', 'dw-s', wordOf(l)));
      det.appendChild(sum);
      var b = el('div', 'dw-b');
      if (l.detail) b.appendChild(el('p', 'dw-d', l.detail));
      var say = sayOf(l);
      if (say) { var p = el('p'); p.appendChild(el('b', null, (l.state === 'met' ? 'Evidence' : 'Gap') + '.')); p.appendChild(document.createTextNode(' ' + say)); b.appendChild(p); }
      if (l.tickets && l.tickets.length) {
        var dt = el('div', 'dw-t');
        l.tickets.forEach(function (k) {
          var a = el('a'); a.appendChild(railCell(railOf(k.state))); a.appendChild(el('span', null, k.title || k.id));
          a.appendChild(el('span', 'f', k.word || ({ d: 'Done', r: 'Running', y: 'Needs you', g: 'Waits on a check', x: 'Failed', o: 'Ready' }[norm(k.state)] || 'Ready'))); dt.appendChild(a);
        });
        b.appendChild(dt);
      }
      det.appendChild(b);
      return det;
    }
    d.refresh = function () {
      clear(list); lines.forEach(function (l, i) { list.appendChild(lineEl(l, i)); });
      cnt.textContent = lines.filter(function (l) { return l.state === 'met'; }).length + ' of ' + lines.length + (o.ongoing ? ' holding' : ' met');
      return d;
    };
    d.setLine = function (i, v) {
      var l = lines[i]; if (!l) return d;
      if (v.state && v.word == null) delete l.word;
      if (v.state && v.note == null) delete l.note;
      Object.assign(l, v); d.refresh(); pop(list.children[i]); return d;
    };
    d.setOpen = function (i, b) { var e = list.children[i]; if (e) e.open = !!b; if (lines[i]) lines[i].open = !!b; return d; };
    d.el = sec; d.lines = lines;
    d.refresh();
    return d;
  }

  // ---- needs panel (view.js needsCard) -----------------------------------------------------------------------------
  function needsPanel(o) {
    o = o || {};
    var p = {}, sec = el('section', 'needs-sum'); sec.setAttribute('aria-label', 'Needs you');
    p.el = sec;
    p.set = function (v) {
      Object.assign(o, v); clear(sec);
      var n = o.count == null ? 1 : o.count;
      var top = el('div', 'ns-top'); top.appendChild(el('b', null, String(n))); top.appendChild(el('span', null, n === 1 ? 'thing needs you' : 'things need you')); sec.appendChild(top);
      var kinds = el('div', 'ns-kinds');
      (o.kinds || [['Pick one', n]]).forEach(function (k) { var s = el('span'); s.appendChild(el('b', null, String(k[1]))); s.appendChild(document.createTextNode(' ' + String(k[0]).toLowerCase())); kinds.appendChild(s); });
      sec.appendChild(kinds);
      var dl = el('dl', 'ns-facts');
      var held = o.held == null ? 'None' : (typeof o.held === 'number' ? (o.held ? o.held + (o.held === 1 ? ' ticket' : ' tickets') : 'None') : o.held);
      [['Oldest wait', o.oldest || '3 h'], ['Work held back', held]].forEach(function (f) { var dv = el('div'); dv.appendChild(el('dt', null, f[0])); dv.appendChild(el('dd', null, f[1])); dl.appendChild(dv); });
      sec.appendChild(dl);
      var a = el('a', 'btn acc sm', 'Start with the oldest '); a.appendChild(el('kbd', null, '↩')); sec.appendChild(a);
      return p;
    };
    return p.set({});
  }

  // ---- questions (view.js choicesHtml / multiPickHtml / questionHeadHtml / answerFooterHtml / askNodeHtml) --------------
  var ELSE_OPT = { key: 'other', label: 'Something else', detail: 'None of these: write your own answer.', other: true, own: true, pros: [], cons: [] };
  var SCREEN = [
    { label: 'Approve', detail: 'Let these lines go out.' }, { label: 'Remove the lines', detail: 'Take the stopped lines out and send the change again.' }, { label: 'Refuse', detail: 'Keep them in. This run stops.' }
  ];
  function readable(l) { var s = String(l == null ? '' : l); return /^[a-z0-9]+(-[a-z0-9]+)+$/.test(s) ? s.replace(/-/g, ' ').replace(/^./, function (c) { return c.toUpperCase(); }) : s; }
  function mkOpts(q) {
    var raw = q.choices || [];
    if (q.kind === 'screen' && !raw.length) raw = SCREEN;
    if (q.kind === 'cap' && !raw.length) raw = ['Go on', 'Stop'];
    var sug = q.suggestion != null ? q.suggestion : (q.kind === 'cap' ? 'Go on' : q.kind === 'screen' ? 'Remove the lines' : null);
    var many = q.kind === 'multi' || q.kind === 'links';
    var opts = raw.map(function (c, i) {
      var o = typeof c === 'string' ? { label: c } : Object.assign({}, c);
      o.key = o.key != null ? String(o.key) : String.fromCharCode(65 + i);
      o.pros = o.pros || []; o.cons = o.cons || [];
      o.detail = o.detail || o.description || '';
      o.suggested = sug != null && (sug === o.key || sug === o.label || sug === i);
      o.i = i; return o;
    });
    opts.sort(function (a, b) { return (b.suggested - a.suggested) || (a.i - b.i); });
    if (!many && opts.length) opts.push(ELSE_OPT);
    return opts;
  }
  var PLACEHOLDER = function (hero) { // a neutral inline picture for compare questions: data URI, no request
    var s = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 300"><rect width="520" height="300" fill="' + ofc('0d1117') + '"/><rect x="40" y="36" width="140" height="12" rx="4" fill="' + ofc('2a2e36') + '"/>') + (hero ? '<rect x="40" y="70" width="440" height="90" rx="8" fill="' + getComputedStyle(document.documentElement).getPropertyValue('--of-amber').trim() + '"/>' : '') + '<rect x="40" y="' + (hero ? 180 : 70) + ('" width="360" height="10" rx="4" fill="' + ofc('3a3e46') + '"/><rect x="40" y="') + (hero ? 200 : 90) + ('" width="300" height="10" rx="4" fill="' + ofc('3a3e46') + '"/></svg>');
    return 'data:image/svg+xml;utf8,' + encodeURIComponent(s);
  };

  // The left-hand list item (view.js needsHtml card / done).
  function questionItem(o) {
    o = o || {};
    var state = o.state || 'open';
    var open = { single: 'Pick one', multi: 'Pick several', links: 'Pick several', text: 'Answer', cap: 'Pick one', screen: 'Pick one', compare: 'Pick one', video: 'Pick one' }[o.kind || 'single'] || o.kind;
    var a = el('a', 'it' + (state === 'open' ? '' : ' done'));
    if (o.current) a.setAttribute('aria-current', 'true');
    var k = el('span', 'k'), lab = el('span', o.current && state === 'open' ? 'need' : null, state === 'sent' ? 'Sent' : state === 'answered' ? 'Answered' : open);
    k.appendChild(lab); k.appendChild(el('span', null, o.age || '3 h ago'));
    a.appendChild(k); a.appendChild(el('span', 'q', o.title || '')); a.appendChild(el('span', 'o', o.outcome || ''));
    var r = { el: a };
    r.setState = function (s) { a.classList.toggle('done', s !== 'open'); lab.textContent = s === 'sent' ? 'Sent' : s === 'answered' ? 'Answered' : open; return r; };
    r.setCurrent = function (b) { if (b) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current'); return r; };
    return r;
  }

  function question(q) {
    q = Object.assign({ kind: 'single', as: 'page', id: 'OF-46', title: 'Pick one' }, q || {});
    var kind = q.kind, isNode = q.as === 'node', many = kind === 'multi' || kind === 'links', textOnly = kind === 'text';
    var opts = textOnly ? [] : mkOpts(q);
    var api = { kindLabel: textOnly ? 'Answer' : many ? 'Pick several' : 'Pick one', opts: opts };
    var pickSet = q.picks != null ? [].concat(q.picks).map(String) : null;     // null = untouched: the suggested ones stand
    var noteOpen = !!q.note;
    var root, form, list, note, send, tools, count, addNote;

    function head() {
      var h = el('div', 'dq'), idr = el('div', 'id');
      idr.appendChild(isNode ? el('span', null, q.id) : el('a', 'lnk', q.id));
      if (q.pos && q.pos.of > 1) idr.appendChild(el('span', 'npos', q.pos.n + ' of ' + q.pos.of));
      h.appendChild(idr);
      var title = kind === 'screen' ? 'Let this change go out?' : q.title;
      h.appendChild(el('h1', (q.long || String(title).length > 160) ? 'long' : '', title));
      if (kind === 'screen') {
        var why = el('ul', 'ql why'); (q.why || ['3 lines change a protected file']).forEach(function (w) { why.appendChild(el('li', null, w)); }); h.appendChild(why);
        if (q.lines && q.lines.length) { var dd = el('details', 'qd'); dd.appendChild(el('summary', null, 'Show the stopped lines')); var ul = el('ul', 'ql'); q.lines.forEach(function (l) { ul.appendChild(el('li', null, l)); }); dd.appendChild(ul); h.appendChild(dd); }
      } else if (q.lines && q.lines.length) { var ql = el('ul', 'ql'); q.lines.forEach(function (l) { ql.appendChild(el('li', null, l)); }); h.appendChild(ql); }
      if (q.commands && q.commands.length) {
        var cs = el('div', 'qcmds');
        q.commands.forEach(function (c) { var w = el('div', 'qcmd'), pre = el('pre', 'qcode'); pre.appendChild(el('code', null, c)); w.appendChild(pre); var b = el('button', 'qsec qcopy', 'Copy'); b.type = 'button'; w.appendChild(b); cs.appendChild(w); });
        h.appendChild(cs);
      }
      if (q.context) h.appendChild(el('div', 'ctx', q.context));
      if (q.files && q.files.length) {
        var att = el('div', 'att');
        q.files.forEach(function (f) { if (f.image) { var a = el('a'), im = el('img'); im.src = f.href; im.alt = f.name || ''; a.appendChild(im); att.appendChild(a); } else att.appendChild(el('a', 'lnk', f.name)); });
        h.appendChild(att);
      }
      return h;
    }
    function media() {
      var w = document.createDocumentFragment();
      if (kind === 'compare') {
        var md = q.media || {}, c = el('div', 'cmp'); c.style.setProperty('--split', (md.split == null ? 50 : md.split) + '%');
        var b = el('img'); b.src = md.before || PLACEHOLDER(0); b.alt = 'Before'; c.appendChild(b);
        var a = el('img', 'aft'); a.src = md.after || PLACEHOLDER(1); a.alt = md.afterLabel || 'After'; c.appendChild(a);
        c.appendChild(el('i', 'hdl')); c.appendChild(el('span', 'tag l', 'Now')); c.appendChild(el('span', 'tag r', md.afterLabel || 'After'));
        w.appendChild(c);
      }
      if (kind === 'video') { var v = el('video', 'qvid'); v.controls = true; v.preload = 'metadata'; if (q.media && q.media.src) v.src = q.media.src; w.appendChild(v); }
      return w;
    }
    function isOn(o) { return pickSet ? pickSet.indexOf(o.key) >= 0 || pickSet.indexOf(o.label) >= 0 : !!(o.suggested && !o.other); }
    function row(o, idx) {
      var wrap = el('div', 'opw' + (o.url ? ' lk' : '')), on = isOn(o);
      var b = el('button', 'op' + (many ? ' many' : '') + (on ? ' pick' : '')); b.type = 'button'; b.setAttribute('role', many ? 'checkbox' : 'radio'); b.setAttribute('aria-checked', String(on)); b.dataset.key = o.key;
      b.appendChild(el('span', 'mk'));
      var ot = el('span', 'ot'), ol = el('span', 'ol');
      if (!many && !o.own && /^[A-Za-z0-9]{1,2}$/.test(o.key)) ol.appendChild(el('i', 'okey', o.key));
      ol.appendChild(el('b', null, readable(o.label)));
      if (o.suggested) { if (!many) ol.appendChild(document.createTextNode(' ')); ol.appendChild(el('i', 'rec', many ? 'suggested' : 'Suggested')); }
      if (!many && !isNode && idx < 9) ol.appendChild(el('kbd', 'okn', String(idx + 1)));
      ot.appendChild(ol);
      if (o.detail) ot.appendChild(el('small', null, o.detail));
      if (!many && (o.pros.length || o.cons.length)) { var pc = el('span', 'pc'); o.pros.forEach(function (x) { pc.appendChild(el('div', 'pro', x)); }); o.cons.forEach(function (x) { pc.appendChild(el('div', 'con', x)); }); ot.appendChild(pc); }
      b.appendChild(ot); wrap.appendChild(b);
      if (o.url) wrap.appendChild(el('a', 'lnk2', 'Open ↗'));
      return wrap;
    }
    function counts() { return opts.filter(isOn).length; }
    function sendLabel() { if (!many) return q.send || 'Send answer'; var c = counts(); return c ? 'Send ' + c + ' ' + (c === 1 ? 'pick' : 'picks') : 'Send answer'; }
    function paint() {
      if (list) Array.prototype.forEach.call(list.querySelectorAll('.op'), function (b) { var o = opts.filter(function (x) { return x.key === b.dataset.key; })[0], on = isOn(o); b.classList.toggle('pick', on); b.setAttribute('aria-checked', String(on)); });
      if (count) count.textContent = counts() + ' of ' + opts.length + ' selected';
      send.textContent = sendLabel();
      var elseOn = !many && opts.some(function (o) { return o.other && isOn(o); });
      var open = noteOpen || !!note.value || textOnly || elseOn;
      note.hidden = !open; addNote.hidden = open;
      if (elseOn) note.placeholder = 'Write what to do instead';
    }
    form = el('form', isNode ? 'qbody' : 'answer qbody'); form.autocomplete = 'off';
    form.addEventListener('submit', function (e) { e.preventDefault(); });
    if (isNode) { form.appendChild(head()); form.appendChild(media()); }
    if (opts.length) {
      if (many) { var pm = el('div', 'pmulti'); list = el('div', 'qopts plist'); list.setAttribute('role', 'group'); list.setAttribute('aria-label', 'Options'); opts.forEach(function (o, i) { list.appendChild(row(o, i)); }); pm.appendChild(list); form.appendChild(pm); }
      else { list = el('div', 'qopts'); list.setAttribute('role', 'radiogroup'); list.setAttribute('aria-label', 'Options'); opts.forEach(function (o, i) { list.appendChild(row(o, i)); }); form.appendChild(list); }
    }
    var qans = el('div', 'qans');
    note = el('textarea', 'field qnote'); note.rows = 3; note.setAttribute('aria-label', 'Answer'); note.value = q.note || '';
    note.placeholder = many ? 'Something else' : textOnly ? 'Write your answer' : 'Anything to add';
    qans.appendChild(note);
    var ft = el('div', 'qft'); tools = el('div', 'qtools');
    if (many && opts.length) {
      var sa = el('button', 'qsec', 'Select all'), sn = el('button', 'qsec', 'Select none'); sa.type = sn.type = 'button';
      count = el('span', 'pcount'); count.setAttribute('role', 'status');
      sa.addEventListener('click', function () { api.selectAll(true); }); sn.addEventListener('click', function () { api.selectAll(false); });
      tools.appendChild(sa); tools.appendChild(sn); tools.appendChild(count);
    }
    if (isNode) { var fp = el('button', 'lnk', 'Full page'); fp.type = 'button'; tools.appendChild(fp); }
    ft.appendChild(tools);
    addNote = el('button', 'qsec', 'Add note'); addNote.type = 'button'; addNote.addEventListener('click', function () { api.showNote(); }); ft.appendChild(addNote);
    send = el('button', 'qadd', sendLabel()); send.type = 'submit'; ft.appendChild(send);
    qans.appendChild(ft); form.appendChild(qans);
    paint();

    if (isNode) { root = el('div', 'qnode on'); root.appendChild(form); }
    else {
      root = el('div', 'dec' + (q.rail ? '' : ' norail'));
      if (q.rail) {
        var nav = el('nav', 'rail inbox'); nav.setAttribute('aria-label', 'Questions');
        var hh = el('div', 'h'); hh.appendChild(el('span', 'f', 'Oldest first')); nav.appendChild(hh);
        q.rail.forEach(function (it) { nav.appendChild(questionItem(it).el); }); root.appendChild(nav);
      }
      var pane = el('section', 'pane'), body = el('div', 'body'); body.style.gap = 'var(--s5)';
      body.appendChild(head()); body.appendChild(media()); body.appendChild(form); pane.appendChild(body); root.appendChild(pane);
    }
    api.el = root; api.form = form;
    api.pick = function (v) {
      var vs = [].concat(v).map(function (x) { return typeof x === 'number' ? (opts[x] && opts[x].key) : String(x); });
      vs = vs.map(function (x) { var o = opts.filter(function (z) { return z.key === x || z.label === x; })[0]; return o ? o.key : x; });
      pickSet = many ? vs : vs.slice(0, 1);
      paint(); return api;
    };
    api.setNote = function (t) { note.value = t; noteOpen = !!t; paint(); return api; };
    api.showNote = function () { noteOpen = true; paint(); return api; };
    api.pressSend = function () { send.classList.add('appui-pressed'); return api; };
    api.selectAll = function (on) { pickSet = on ? opts.map(function (o) { return o.key; }) : []; paint(); return api; };
    // The answered view the Needs page shows after Send: "You answered" with the words, and where the ticket goes next.
    api.answer = function (value, ao) {
      ao = ao || {};
      var labelOf = function (x) { var op = opts.filter(function (z) { return z.key === x || z.label === x; })[0]; return op ? readable(op.label) : x; };
      var text = value == null ? '' : [].concat(value).map(labelOf).join(', ');
      var status = ao.status || 'pending';
      var words = { pending: 'Outcome Factory reads it at its next check; then the ticket continues.', ready: 'The ticket is ready again. It starts when a slot is free.', running: 'The ticket is running again.', done: 'The ticket is done.' }[status] || status;
      var b = el('div', 'body'); b.style.gap = 'var(--s4)';
      var dq = el('div', 'dq'); dq.appendChild(el('div', 'id', q.id + (q.ticket ? ' · ' + q.ticket : ''))); dq.appendChild(el('h1', '', q.title)); b.appendChild(dq);
      var g = el('div', 'goal'); g.appendChild(el('div', 'o', 'You answered')); var gb = el('div'); gb.appendChild(el('b', null, text)); g.appendChild(gb); b.appendChild(g);
      var p = el('p', status === 'pending' ? 'f' : 'msg-ok', words); p.setAttribute('role', 'status'); p.style.margin = '0'; b.appendChild(p);
      var rw = el('div'); rw.style.cssText = 'display:flex;gap:var(--s2)';
      var nx = el('a', 'btn acc', 'Next question '); nx.appendChild(el('kbd', null, 'j')); rw.appendChild(nx); b.appendChild(rw);
      if (isNode) { clear(root); root.appendChild(b); } else { var pane2 = root.querySelector('.pane'); clear(pane2); pane2.appendChild(b); }
      return api;
    };
    if (list) list.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('.op'); if (!b) return;
      var key = b.dataset.key;
      if (many) { var cur = pickSet ? pickSet.slice() : opts.filter(isOn).map(function (o) { return o.key; }), at = cur.indexOf(key); if (at >= 0) cur.splice(at, 1); else cur.push(key); pickSet = cur; paint(); }
      else api.pick(key);
    });
    return api;
  }

  // ---- toolbar (view.js graph head: the title card and the tools bar) ----------------------------------------------
  function toolbar(o) {
    o = o || {};
    var t = {};
    var title = el('div', 'gfloat gtools gtitle'), row = el('div', 'gt-row'), gt = el('b', 'gt', o.title || 'All outcomes');
    gt.title = o.title || 'All outcomes'; row.appendChild(gt); title.appendChild(row);
    var sum = el('div', 'gsum'); title.appendChild(sum);
    var bar = el('div', 'gfloat gcam gbar'); bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', 'Graph tools');
    var ws = o.workstream || { label: 'All workstreams', count: 8 };
    var sm = el('div', 'wsdd'), summ = el('div', 'tbtn off');
    summ.appendChild(document.createTextNode(ws.label + ' ')); summ.appendChild(el('span', 'wn', String(ws.count))); summ.appendChild(icon('chevron-down', 14)); sm.appendChild(summ); bar.appendChild(sm);
    var pause = el('button', 'tbtn wspz', 'Pause all workstreams'); pause.type = 'button'; pause.disabled = true; bar.appendChild(pause);
    var sw = function (label, on) { var b = el('button', 'gsw'); b.type = 'button'; b.setAttribute('role', 'switch'); b.setAttribute('aria-label', label); b.setAttribute('aria-checked', String(!!on)); var i = el('i'); i.setAttribute('aria-hidden', 'true'); b.appendChild(i); b.appendChild(el('span', null, label)); return b; };
    var nums = sw('Order numbers', true); bar.appendChild(nums);
    var vs = function () { var i = el('i', 'vsep'); i.setAttribute('aria-hidden', 'true'); return i; };
    bar.appendChild(vs());
    var find = el('button', 'tbtn', 'Find'); find.type = 'button'; find.disabled = true; bar.appendChild(find);
    var fit = el('button', 'tbtn', 'Fit'); fit.type = 'button'; fit.disabled = true; bar.appendChild(fit);
    var z = el('span', 'gz', '100%'); bar.appendChild(z); bar.appendChild(vs());
    var garr = el('span', 'garr'), gi = el('div', 'garr-in'); var mv = sw('Move cards', false); mv.disabled = true; gi.appendChild(mv); garr.appendChild(gi); bar.appendChild(garr);
    var needBtn = null, bits = [];
    t.setBits = function (b) {
      bits = b; clear(sum);
      b.forEach(function (x, i) { if (i) { var d = el('i', 'dot'); d.setAttribute('aria-hidden', 'true'); sum.appendChild(d); } sum.appendChild(el('span', null, x)); });
      if (needBtn) sum.appendChild(needBtn);
      return t;
    };
    t.setNeeds = function (n) {
      if (needBtn && needBtn.parentNode) needBtn.parentNode.removeChild(needBtn);
      needBtn = null;
      if (n) { needBtn = el('button', 'gneed'); needBtn.type = 'button'; var i = el('i'); i.setAttribute('aria-hidden', 'true'); needBtn.appendChild(i); needBtn.appendChild(el('span', null, n + ' ' + (n === 1 ? 'needs' : 'need') + ' you')); sum.appendChild(needBtn); pop(needBtn); }
      return t;
    };
    t.setZoom = function (pct) { z.textContent = Math.round(pct) + '%'; return t; };
    t.setNumbers = function (on) { nums.setAttribute('aria-checked', String(!!on)); return t; };
    t.title = title; t.bar = bar; t.nums = nums;
    t.setBits(o.bits || ['8 outcomes', '13 of 35 tickets done', '4 running']); t.setNeeds(o.needs == null ? 3 : o.needs);
    return t;
  }

  // ---- canvas (graph.js drawGraph: .gcanvas > .gworld + .gwires, curveD wires, apply() for the view) --------------------
  var curveD = function (x1, y1, x2, y2) { var c = Math.max(50, Math.abs(x2 - x1) / 2); return 'M' + x1 + ' ' + y1 + 'C' + (x1 + c) + ' ' + y1 + ' ' + (x2 - c) + ' ' + y2 + ' ' + x2 + ' ' + y2; };
  var num = function (v) { return parseFloat(v) || 0; };
  var EASE = 'cubic-bezier(.2,.75,.2,1)';
  function canvas(o) {
    o = o || {};
    var cv = { nodes: [], wires: [] };
    var root = el('div', 'appui appui-canvas');
    root.style.width = typeof o.width === 'number' ? o.width + 'px' : (o.width || '100%');
    root.style.height = typeof o.height === 'number' ? o.height + 'px' : (o.height || '100%');
    var graph = el('div', 'graph home'), body = el('div', 'gbody'), box = el('div', 'gcanvas'), world = el('div', 'gworld');
    var sv = svg('svg', { 'class': 'gwires', width: 1, height: 1 });
    var mid = 'appui-xws-' + (++uid);
    sv.appendChild(svg('defs', {}, [svg('marker', { id: mid, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, [svg('path', { d: 'M0 1.5 L9 5 L0 8.5', 'class': 'xws-tip' })])]));
    world.appendChild(sv); box.appendChild(world); body.appendChild(box); graph.appendChild(body); root.appendChild(graph);
    cv.el = root; cv.box = box; cv.world = world; cv.svg = sv; cv.body = body;
    var view = Object.assign({ x: 0, y: 0, k: 1 }, o.view || {});
    var mini = null, qn = null;

    function apply(ms) {
      world.style.transition = ms ? 'transform ' + ms + 'ms ' + EASE : 'none';
      box.style.transition = ms ? 'background-position ' + ms + 'ms ' + EASE + ', background-size ' + ms + 'ms ' + EASE : 'none';
      world.style.transform = 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.k + ')';
      box.style.backgroundPosition = view.x + 'px ' + view.y + 'px';
      box.style.backgroundSize = (18 * view.k) + 'px ' + (18 * view.k) + 'px';
      if (mini) paintMini();
    }
    cv.setView = function (v, ms) { Object.assign(view, v); apply(reduce() ? 0 : (ms || 0)); return cv; };
    cv.getView = function () { return Object.assign({}, view); };
    cv.add = function (n, x, y) {
      var e = node(n);
      if (x != null) e.style.left = x + 'px';
      if (y != null) e.style.top = y + 'px';
      world.appendChild(e);
      if (cv.nodes.indexOf(n) < 0) cv.nodes.push(n);
      if (mini) paintMini();
      return n;
    };
    cv.move = function (n, x, y, ms) {
      var e = node(n);
      e.style.transition = ms && !reduce() ? 'left ' + ms + 'ms ' + EASE + ', top ' + ms + 'ms ' + EASE : '';
      e.style.left = x + 'px'; e.style.top = y + 'px';
      cv.redraw();
      if (ms && !reduce()) { // keep the wires on the card while it glides
        var t0 = performance.now(), step = function (now) { cv.redraw(); if (now - t0 < ms + 50) requestAnimationFrame(step); }; requestAnimationFrame(step);
      }
      return cv;
    };
    function ends(w) {
      var a = node(w.from), b = node(w.to), ay = (w.from && w.from.portY) || 20, by = (w.to && w.to.portY) || 20;
      var ax = num(a.style.left) + (a.offsetWidth || num(a.style.width)), bx = num(b.style.left);
      return [ax, num(a.style.top) + ay, bx, num(b.style.top) + by];
    }
    function liveBox(e) { // a node mid-glide: read the painted left/top, not the target
      var cs = e.style.transition ? getComputedStyle(e) : null;
      return cs ? [num(cs.left), num(cs.top)] : [num(e.style.left), num(e.style.top)];
    }
    cv.wire = function (from, to, wo) {
      wo = wo || {};
      var p = svg('path', { 'stroke-width': 1.5, fill: 'none' });
      if (wo.kind && wo.kind !== 'plain') p.setAttribute('class', wo.kind);
      if (wo.kind === 'xws') p.setAttribute('marker-end', 'url(#' + mid + ')');
      var w = { from: from, to: to, el: p };
      sv.appendChild(p);
      node(from).classList.add('po'); node(to).classList.add('pi');
      var e = ends(w); p.setAttribute('d', curveD(e[0], e[1], e[2], e[3]));
      w.remove = function () { if (p.parentNode) p.parentNode.removeChild(p); cv.wires.splice(cv.wires.indexOf(w), 1); };
      w.draw = function (ms) {
        if (reduce()) return w;
        var len = p.getTotalLength ? p.getTotalLength() : 600;
        p.style.transition = 'none'; p.style.setProperty('stroke-dasharray', len + ' ' + len, 'important'); p.style.setProperty('stroke-dashoffset', String(len), 'important');
        void p.getBoundingClientRect();
        p.style.transition = 'stroke-dashoffset ' + (ms || 600) + 'ms ' + EASE; p.style.setProperty('stroke-dashoffset', '0', 'important');
        setTimeout(function () { p.style.removeProperty('stroke-dasharray'); p.style.removeProperty('stroke-dashoffset'); p.style.transition = ''; }, (ms || 600) + 60);
        return w;
      };
      cv.wires.push(w);
      if (wo.draw) w.draw(wo.draw);
      return w;
    };
    cv.redraw = function () {
      cv.wires.forEach(function (w) {
        var a = node(w.from), b = node(w.to), pa = liveBox(a), pb = liveBox(b);
        var x1 = pa[0] + (a.offsetWidth || num(a.style.width)), y1 = pa[1] + ((w.from && w.from.portY) || 20), x2 = pb[0], y2 = pb[1] + ((w.to && w.to.portY) || 20);
        w.el.setAttribute('d', curveD(x1, y1, x2, y2));
      });
      if (qn && qn.update) qn.update();
      if (mini) paintMini();
      return cv;
    };
    cv.focus = function (n) {
      var id = n ? node(n) : null, keep = [];
      box.classList.toggle('focus', !!id);
      cv.wires.forEach(function (w) { var on = id && (node(w.from) === id || node(w.to) === id); w.el.classList.toggle('lit', !!on); if (on) keep.push(node(w.from), node(w.to)); });
      cv.nodes.forEach(function (x) { var e = node(x); e.classList.toggle('lit', !!id && (e === id || keep.indexOf(e) >= 0)); });
      return cv;
    };
    cv.lane = function (l) {
      var alt = l.alt != null ? l.alt : (world.querySelectorAll('.lband').length % 2 === 1);
      var band = el('div', 'lband' + (alt ? ' alt' : '')), head = el('div', 'lhead' + (alt ? ' alt' : ''));
      var w = l.width || 1400, h = l.h || 240, y = l.y || 0;
      band.style.cssText = 'left:0px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px';
      head.style.cssText = 'left:0px;top:' + y + 'px;width:176px;height:' + h + 'px';
      head.appendChild(el('b', 'lid', l.id || 'rest'));
      head.appendChild(el('span', 'lv', l.catchAll ? 'Everything else' : (l.values || []).join(', ')));
      var cells = null;
      var paint = function (used) {
        if (cells && cells.parentNode) cells.parentNode.removeChild(cells);
        if (!(l.slots > 0)) return;
        cells = el('span', 'cells lcells'); cells.setAttribute('role', 'img');
        for (var i = 0; i < Math.min(l.slots, 10); i++) cells.appendChild(railCell(i < used ? 'r' : 'n'));
        if (l.slots > 10) cells.appendChild(el('em', null, '+' + (l.slots - 10)));
        head.appendChild(cells);
      };
      paint(l.used || 0);
      world.insertBefore(band, world.firstChild); world.insertBefore(head, band.nextSibling);
      box.classList.add('lanes');
      return { band: band, head: head, setUsed: function (u) { paint(u); } };
    };
    cv.askNode = function (n, qEl, ao) {
      ao = ao || {};
      var host = node(n), q = node(qEl);
      var path = svg('path', { 'class': 'askw', fill: 'none' }); sv.appendChild(path);
      world.appendChild(q);
      var upd = function () {
        var px = num(host.style.left), py = num(host.style.top), w = host.offsetWidth || num(host.style.width);
        var qx = px + w + (ao.dx == null ? 70 : ao.dx), qy = py, x1 = px + w, y1 = py + 13;
        q.style.left = qx + 'px'; q.style.top = qy + 'px';
        path.setAttribute('d', 'M' + x1 + ' ' + y1 + 'C' + (x1 + 35) + ' ' + y1 + ' ' + (qx - 35) + ' ' + (qy + 13) + ' ' + qx + ' ' + (qy + 13));
      };
      upd();
      box.classList.add('dim'); host.classList.add('focus');
      qn = { update: upd };
      return { el: q, update: upd, close: function () { if (q.parentNode) q.parentNode.removeChild(q); if (path.parentNode) path.parentNode.removeChild(path); box.classList.remove('dim'); host.classList.remove('focus'); qn = null; } };
    };
    cv.toolbar = function (to) {
      var t = toolbar(to); body.appendChild(t.title); body.appendChild(t.bar);
      t.nums.addEventListener('click', function () { var on = t.nums.getAttribute('aria-checked') !== 'true'; t.setNumbers(on); cv.setOrderNumbers(on); });
      return t;
    };
    cv.setOrderNumbers = function (on) { root.classList.toggle('no-nums', !on); return cv; };

    function bounds() {
      var pts = cv.nodes.map(function (n) { var e = node(n); return [num(e.style.left), num(e.style.top), num(e.style.left) + (e.offsetWidth || num(e.style.width)), num(e.style.top) + (e.offsetHeight || 60), e]; });
      if (!pts.length) return { x0: 0, y0: 0, x1: 1, y1: 1, pts: pts };
      var min = function (i) { return Math.min.apply(0, pts.map(function (p) { return p[i]; })); }, max = function (i) { return Math.max.apply(0, pts.map(function (p) { return p[i]; })); };
      return { x0: min(0), y0: 0, x1: max(2), y1: max(3), pts: pts };
    }
    function paintMini() {
      var bb = bounds(), ms = Math.min(150 / (bb.x1 - bb.x0 || 1), 90 / (bb.y1 - bb.y0 || 1));
      clear(mini);
      bb.pts.forEach(function (p) {
        var cl = p[4].className, c = /\bworking\b/.test(cl) ? 'working' : /\bdone\b/.test(cl) ? 'done' : /\bwaiting\b/.test(cl) ? 'waiting' : /\bfailed\b/.test(cl) ? 'failed' : '';
        var i = el('i', c); i.style.cssText = 'left:' + (6 + (p[0] - bb.x0) * ms) + 'px;top:' + (6 + (p[1] - bb.y0) * ms) + 'px;width:' + Math.max(3, (p[2] - p[0]) * ms) + 'px;height:' + Math.max(2, (p[3] - p[1]) * ms) + 'px';
        mini.appendChild(i);
      });
      var W = box.clientWidth || 800, H = box.clientHeight || 500, vw = el('b', 'vw');
      vw.style.cssText = 'left:' + (6 + (-view.x / view.k - bb.x0) * ms) + 'px;top:' + (6 + (-view.y / view.k - bb.y0) * ms) + 'px;width:' + (W / view.k * ms) + 'px;height:' + (H / view.k * ms) + 'px';
      mini.appendChild(vw);
      mini.style.width = ((bb.x1 - bb.x0) * ms + 12) + 'px'; mini.style.height = ((bb.y1 - bb.y0) * ms + 12) + 'px';
    }
    cv.minimap = function (on) {
      if (on === false) { if (mini && mini.parentNode) mini.parentNode.removeChild(mini); mini = null; return cv; }
      if (!mini) { mini = el('div', 'gmini'); box.appendChild(mini); }
      paintMini(); return cv;
    };
    apply(0);
    return cv;
  }

  function host(child, o) {
    o = o || {};
    var h = el('div', 'appui');
    if (o.width) h.style.width = typeof o.width === 'number' ? o.width + 'px' : o.width;
    if (o.height) h.style.height = typeof o.height === 'number' ? o.height + 'px' : o.height;
    h.appendChild(node(child));
    return h;
  }
  function stage(e) { e.classList.add('appui'); return e; }

  // ---- the window strip (index.html header.tb; the three window buttons are the Mac window's own, in the bar's left padding) --
  function windowStrip(o) {
    o = o || {};
    var h = el('div', 'appui in-app'), tb = el('header', 'tb'), win = el('span', 'tb-win'), title = el('span', 'tb-title', o.title || 'Outcome Factory');
    win.setAttribute('aria-hidden', 'true'); for (var i = 0; i < 3; i++) win.appendChild(el('i'));
    tb.appendChild(win); tb.appendChild(title); tb.appendChild(el('span', 'sp')); h.appendChild(tb);
    return { el: h, title: title, setTitle: function (t) { title.textContent = t; } };
  }
  // ---- the goal input (view.js new outcome page: .nw with its top bar, the question, and form.nw-say.first) ----------------
  function goalInput(o) {
    o = o || {};
    var h = el('div', 'appui'), nw = el('div', 'nw'), top = el('header', 'nw-top'), col = el('div', 'nw-col'), say = el('div', 'nw-say first');
    top.appendChild(el('span', 'nw-crumb', o.label || 'New outcome')); top.appendChild(el('span', 'nw-step', o.step || 'Describe it'));
    var field = el('p', 'inp'), go = el('button', 'btn sm acc'); go.type = 'button'; go.disabled = true;
    go.appendChild(document.createTextNode((o.send || 'Start the intake') + ' ')); go.appendChild(el('kbd', null, '\u21a9'));
    say.appendChild(field); say.appendChild(go);
    col.appendChild(el('h1', null, o.prompt || 'What should be true when this is done?')); col.appendChild(say);
    nw.appendChild(top); nw.appendChild(col); h.appendChild(nw);
    return { el: h, field: field, button: go };
  }
  // ---- add work (view.js addWorkHtml: the box under "+ Add a ticket", with ideas below the text box) -----------------------
  function addWork(o) {
    o = o || {};
    var h = el('div', 'appui'), box = el('div', 'qnode on addw'), nh = el('div', 'nh'), body = el('div', 'qbody');
    box.dataset.kind = 'add';
    nh.appendChild(el('span', 'nname', o.title || 'Add a ticket')); if (o.where) nh.appendChild(el('span', 'qwhere', o.where));
    var x = el('button', 'qx', '\u00d7'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); nh.appendChild(x);
    var field = el('div', 'field'), typed = el('span', 'typed', o.text || ''); field.appendChild(typed); field.appendChild(el('span', 'caret'));
    var ideas = el('div', 'ideas'); ideas.appendChild(el('span', 'ilbl2', o.ideasLabel || 'Ideas'));
    (o.ideas || []).forEach(function (d) { var b = el('button', 'idea' + (d.key === o.pick ? ' pick' : ''), d.text); b.type = 'button'; b.dataset.k = d.key; ideas.appendChild(b); });
    var sub = el('div', 'qsubmit'), go = el('button', 'qadd', o.submit || 'Add to the outcome'); go.type = 'button'; sub.appendChild(go);
    body.appendChild(field); body.appendChild(ideas); body.appendChild(sub);
    box.appendChild(nh); box.appendChild(body); h.appendChild(box);
    return { el: h, field: field, typed: typed, ideas: ideas, submit: go };
  }
  // ---- coach: the next step to take, in the app's tip --------------------------------------------------------------------
  function coach(text) {
    var h = el('div', 'appui'), tip = el('span', 'oc-tip free'), n = el('span', 'n', text || '');
    tip.appendChild(n); h.appendChild(tip);
    return { el: h, set: function (t) { if (n.textContent !== t) n.textContent = t; } };
  }

  window.AppUI = {
    windowStrip: windowStrip, goalInput: goalInput, addWork: addWork, coach: coach,
    icon: icon, cell: cell, railCell: railCell, host: host, stage: stage,
    canvas: canvas, outcomeNode: outcomeNode, ticketCard: ticketCard, group: group, doneWhenList: doneWhenList,
    needsPanel: needsPanel, question: question, questionItem: questionItem, toolbar: toolbar, curveD: curveD
  };
})();
