// numbers mock-up: draws the ticket squares and the floor's lines, and plays the entrance once in view.
(function () {
  var sec = document.getElementById('numbers');
  if (!sec) return;
  var root = document.documentElement, reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  function add(host, tag, cls) { var e = document.createElement(tag); if (cls) e.className = cls; host.appendChild(e); return e; }
  var cells = sec.querySelector('.nb-cells'), done = +cells.dataset.done, open = +cells.dataset.open;
  for (var i = 0; i < done + open; i++) add(cells, 'i', 'oc-tk ' + (i < done ? 'd' : 'o'));
  var mini = sec.querySelector('.nb-mini');
  for (i = 0; i < +mini.dataset.done + +mini.dataset.bad; i++) add(mini, 'i', 'oc-tk ' + (i < +mini.dataset.done ? 'd' : 'x'));
  sec.querySelectorAll('.nb-amb').forEach(function (h) { for (var k = 0; k < +h.dataset.n; k++) add(h, 'i'); });
  function wave() { // left to right, top to bottom a little
    var cols = getComputedStyle(cells).gridTemplateColumns.split(' ').length;
    [].forEach.call(cells.children, function (c, k) { c.style.setProperty('--d', ((k % cols) * 28 + Math.floor(k / cols) * 60) + 'ms'); });
  }

  var floor = sec.querySelector('.nb-floor'), svg = sec.querySelector('.nb-wires'), fail = sec.querySelector('.nb-fail');
  var NS = 'http://www.w3.org/2000/svg';
  function s(tag, at) { var e = document.createElementNS(NS, tag); for (var k in at) e.setAttribute(k, at[k]); svg.appendChild(e); return e; }
  function draw(moving) {
    if (!floor.offsetWidth) return;
    svg.replaceChildren();
    var F = floor.getBoundingClientRect(), empty = root.dataset.state === 'empty';
    function box(q) { var r = floor.querySelector(q).getBoundingClientRect(); return { l: r.left - F.left - 1, r: r.right - F.left - 1, t: r.top - F.top - 1, b: r.bottom - F.top - 1, x: (r.left + r.right) / 2 - F.left - 1, y: (r.top + r.bottom) / 2 - F.top - 1 }; }
    var t = box('.nb-t'), p = box('.nb-p'), o = box('.nb-o'), down = t.x === p.x || Math.abs(t.x - p.x) < 2;
    var k = down ? 1 : 2; // px of line per thousand; a line is as thick as the count leaving its start
    function link(a, b) {
      if (down) return 'M' + a.x + ' ' + a.b + 'L' + b.x + ' ' + b.t;
      var m = (a.r + b.l) / 2; return 'M' + a.r + ' ' + a.y + 'C' + m + ' ' + a.y + ' ' + m + ' ' + b.y + ' ' + b.l + ' ' + b.y;
    }
    function line(d, w, col, n, dot, dur) {
      s('path', empty ? { d: d, fill: 'none', stroke: 'rgba(242,239,233,.22)', 'stroke-width': 1, 'stroke-dasharray': '4 5' } : { d: d, fill: 'none', stroke: col, 'stroke-width': w });
      if (empty || !n) return;
      for (var j = 0; j < n; j++) {
        var sq = s('rect', { x: -4, y: -4, width: 8, height: 8, rx: 2, fill: dot });
        var dy = down ? 0 : (j % 2 ? 1 : -1) * w * .18, dx = down ? (j % 2 ? 1 : -1) * w * .18 : 0;
        if (moving) {
          sq.setAttribute('x', -4 + dx); sq.setAttribute('y', -4 + dy); sq.setAttribute('opacity', 0);
          var m = document.createElementNS(NS, 'animateMotion'), v = document.createElementNS(NS, 'set');
          var begin = (svg.getCurrentTime() + j * dur / n) + 's';
          m.setAttribute('path', d); m.setAttribute('dur', dur + 's'); m.setAttribute('begin', begin); m.setAttribute('repeatCount', 'indefinite');
          v.setAttribute('attributeName', 'opacity'); v.setAttribute('to', '1'); v.setAttribute('begin', begin);
          sq.appendChild(m); sq.appendChild(v);
        } else {
          var path = svg.firstChild.cloneNode(); path.setAttribute('d', d);
          var at = path.getPointAtLength(path.getTotalLength() * (j + .5) / n);
          sq.setAttribute('x', at.x - 4 + dx); sq.setAttribute('y', at.y - 4 + dy);
        }
      }
    }
    var first = link(t, p);
    line(first, 41.7 * k, 'rgba(242,239,233,.11)', 8, 'rgba(242,239,233,.75)', 3.2);
    line(link(p, o), 28.9 * k, 'rgba(143,208,142,.24)', 6, '#8fd08e', 3.2);
    if (!empty) {
      var q = box('.nb-queue');
      line(down ? 'M' + t.x + ' ' + (q.b + 8) + 'L' + t.x + ' ' + t.t : link({ r: q.r + 6, y: t.y }, t), 6.3 * k, 'rgba(224,164,88,.45)', 0);
      // the 4% that fail: 4% of the line it leaves, back to the start of the work
      var loop, w = 41.7 * k * .04;
      if (down) {
        var y = t.b + 56, x = t.x + 41.7 * k / 2 - 1;
        loop = 'M' + x + ' ' + y + 'C' + (t.r + 40) + ' ' + y + ' ' + (t.r + 40) + ' ' + t.y + ' ' + t.r + ' ' + t.y;
        fail.style.left = (x + 14) + 'px'; fail.style.top = (y + 4) + 'px'; fail.style.width = 'auto';
      } else {
        var mx = (t.r + p.l) / 2, edge = t.y + 41.7 * k / 2 - 1, low = t.b + 56;
        loop = 'M' + mx + ' ' + edge + 'C' + (mx + 16) + ' ' + low + ' ' + t.x + ' ' + (low + 12) + ' ' + t.x + ' ' + t.b;
        fail.style.left = (t.x - 4) + 'px'; fail.style.top = (low + 8) + 'px';
      }
      s('path', { d: loop, fill: 'none', stroke: '#d0644f', 'stroke-width': w, 'stroke-linecap': 'round' });
      var tip = down ? 'M' + (t.r + 8) + ' ' + (t.y - 5) + 'L' + t.r + ' ' + t.y + 'L' + (t.r + 8) + ' ' + (t.y + 5) : 'M' + (t.x - 5) + ' ' + (t.b + 8) + 'L' + t.x + ' ' + t.b + 'L' + (t.x + 5) + ' ' + (t.b + 8);
      s('path', { d: tip, fill: 'none', stroke: '#d0644f', 'stroke-width': 2 });
    }
  }

  var seen = false;
  function paint() { wave(); draw(seen && !reduce && root.dataset.state !== 'empty'); }
  function play() {
    seen = true;
    sec.classList.remove('in'); if (!reduce) sec.classList.add('armed');
    paint(); void sec.offsetWidth; sec.classList.add('in');
  }
  paint();
  if (!reduce) sec.classList.add('armed');
  if (!('IntersectionObserver' in window)) play();
  else new IntersectionObserver(function (es, io) {
    if (es.some(function (e) { return e.isIntersecting; })) { io.disconnect(); play(); }
  }, { rootMargin: '0px 0px -35% 0px' }).observe(sec.querySelector('.nb-small').parentNode);
  addEventListener('mock:change', function () { var r = sec.getBoundingClientRect(); if (r.top < innerHeight && r.bottom > 0) play(); else paint(); });
  var tm; addEventListener('resize', function () { clearTimeout(tm); tm = setTimeout(paint, 150); });
  if (document.fonts) document.fonts.ready.then(paint);
})();
