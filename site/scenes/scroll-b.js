// Chapter B: go inside one idea. One card carries ticket -> done-when -> outcome -> compound outcome.
// render(p) is a pure function of p: it only sets transform / opacity / size from p.
(() => {
  const SX = window.SX; if (!SX) return;
  const { seg, lerp, ease, clamp } = SX;
  const E = (p, a, b) => ease(seg(p, a, b));
  const G = (p, a, b) => seg(p, a, b);
  const L = (A, B, t) => ({ x: lerp(A.x, B.x, t), y: lerp(A.y, B.y, t), w: lerp(A.w, B.w, t), h: lerp(A.h, B.h, t) });
  const S0 = { x: 470, y: 312, w: 340, h: 96 }, S2 = { x: 310, y: 332, w: 660, h: 56 }, S3 = { x: 310, y: 235, w: 660, h: 250 },
    S4 = { x: 108, y: 235, w: 660, h: 250 }, SC = { x: 314, y: 291, w: 652, h: 52 },
    PAR = { x: 290, y: 225, w: 700, h: 276 }, PARC = { x: 284, y: 228, w: 712, h: 52 }, GR = { x: 260, y: 162, w: 760, h: 396 };
  const QX = 792, QY = 232, VX = 792, VY = 210;
  const op = (e, v) => { v = clamp(v); e.style.opacity = v; e.style.visibility = v < .004 ? 'hidden' : 'visible'; };
  const at = (e, x, y, extra) => { e.style.transform = 'translate(' + x + 'px,' + y + 'px)' + (extra || ''); };
  const mixc = (a, b, t) => 'rgb(' + a.map((v, i) => Math.round(lerp(v, b[i], t))).join(',') + ')';
  const NORM = [44, 46, 52], AMB = [224, 164, 88], GRN = [100, 150, 100];
  let N;

  SX.add({
    id: 'b', len: 7,
    mount(layer) {
      const mk = (cls, par, txt) => { const e = document.createElement('div'); e.className = cls; if (txt != null) e.textContent = txt; (par || layer).appendChild(e); return e; };
      const sq = (par) => { const s = mk('bx-sq', par); s.on = mk('bx-on', s); return s; };
      const row = (par, txt) => { const r = mk('bx-row', par); mk('bx-lt', r, txt); r.sq = sq(r); return r; };
      N = {};
      N.lab = mk('bx-lab'); N.labs = ['Ticket', 'Done when', 'Outcome', 'Compound outcome', '…and again'].map(t => mk('', N.lab, t));
      N.gr = mk('bx-gr'); N.gr.t = mk('bx-t20', N.gr, 'Everything on your list'); N.gr.t.style.cssText = 'left:24px;top:20px';
      N.gr.rows = ['First 100 players', 'A secret night level', 'Android too', 'Stickers of the characters'].map(t => row(N.gr, t));
      // question
      N.q = mk('bx-q'); mk('bx-qtag', N.q, 'Only you can decide'); mk('bx-qt', N.q, 'Most testers fail level 4. Make it easier, or keep it?');
      N.opts = ['Make it easier', 'Keep it hard', 'Add a hint'].map((t, i) => {
        const o = mk('bx-opt', N.q); o.style.top = (96 + i * 48) + 'px'; o.sq = mk('bx-sq', o); mk('bx-ot', o, t);
        if (i === 0) { mk('bx-sg', o, 'Suggested'); o.sel = mk('bx-sel', o); o.ck = mk('bx-ck', o.sq); }
        return o;
      });
      // verdict
      N.vp = mk('bx-vp'); N.pill = mk('bx-pill', N.vp); N.p1 = mk('', N.pill, 'Verdict · turn 1'); N.p2 = mk('', N.pill, 'Verdict · turn 2');
      N.vr = ['Every level plays', 'Jumps feel right', 'Opens in 2 seconds'].map((t, i) => {
        const y = 58 + i * 58, r = {};
        r.m = mk('bx-vm', N.vp); r.m.style.top = (y + 2) + 'px';
        r.n = mk('bx-vm n', r.m); r.k = mk('bx-vm k', r.m);
        const c = mk('bx-vc', N.vp, t); c.style.top = y + 'px';
        r.j = mk('bx-vj', N.vp, 'Met'); r.j.style.top = (y + 22) + 'px';
        if (i === 2) { r.jn = mk('bx-vj n', N.vp, 'Not met: opens in five seconds'); r.jn.style.top = (y + 22) + 'px'; }
        return r;
      });
      N.f1 = mk('bx-vf', N.vp, 'Filed one more ticket itself:'); N.f1.style.top = '236px';
      N.f2 = mk('bx-vf', N.vp, 'make it load faster.'); N.f2.style.top = '256px';
      // parent
      N.par = mk('bx-par'); N.pw = mk('bx-grp', N.par);
      N.pt = mk('bx-t20', N.pw, 'The game is out'); N.pt.style.cssText = 'left:24px;top:20px';
      N.ps = ['On the App Store', 'The trailer'].map((t, i) => { return row(N.pw, t); });
      N.pc = mk('bx-grp', N.par); N.pct = mk('bx-t15', N.pc, 'The game is out'); N.pct.style.cssText = 'left:18px;top:15px'; N.pcs = sq(N.pc); N.pcs.style.cssText = 'left:auto;right:17px;top:18px';
      // card
      N.card = mk('bx-card'); const go = N.go = mk('bx-grp', N.card);
      N.tmA = mk('bx-t17', go, 'Build the game');
      N.tk = mk('bx-t17 bx-wrap', go, 'Lay out 8 levels');
      N.dw = mk('bx-dw', go, 'Done when');
      N.lt1 = mk('bx-lt', go, 'Every level plays');
      N.sqs = [0, 1, 2].map(() => sq(go));
      N.tmB = mk('bx-t20', go, 'Build the game');
      N.seps = [64, 118, 172].map(y => { const s = mk('bx-sep', go); s.style.top = y + 'px'; s.style.width = '100%'; return s; });
      N.r2t = mk('bx-lt', go, 'Jumps feel right'); N.r3t = mk('bx-lt', go, 'Opens in 2 seconds');
      N.r2s = sq(go); N.r3s = sq(go); N.r3g = mk('bx-rg', N.r3s); N.r3a = mk('bx-ra', N.r3s);
      N.stamp = mk('bx-stamp', go, 'Passed');
      N.gc = mk('bx-grp', N.card); N.tmC = mk('bx-t15', N.gc, 'Build the game'); N.sqC = sq(N.gc); N.sqC.on.style.opacity = 1;
      N.chip = mk('bx-chip', null, 'make it load faster');
      N.cur = mk('bx-cur'); N.cur.innerHTML = ('<svg width="16" height="22" viewBox="0 0 16 22"><path d="M1 1 V17 L5.5 13 L8.5 20 L11 19 L8 12 H14 Z" fill="' + ofc('f2efe9') + '" stroke="' + ofc('0d0c0a') + '" stroke-width="1.2" stroke-linejoin="round"/></svg>');
    },
    render(p) {
      const g = (a, b) => G(p, a, b), e = (a, b) => E(p, a, b);
      // ---- card box
      let b = L(S0, S2, e(.09, .12)); b = L(b, S3, e(.20, .235)); b = L(b, S4, e(.31, .33)); b = L(b, SC, e(.662, .69));
      const Wi = b.w - 2, Hi = b.h - 2;
      const amb = g(.325, .335) * (1 - g(.415, .43));
      const c = N.card;
      c.style.width = b.w + 'px'; c.style.height = b.h + 'px'; at(c, b.x, b.y);
      c.style.borderColor = mixc(NORM, AMB, amb);
      c.style.boxShadow = amb > .01 ? '0 0 ' + (30 * amb) + 'px rgba(224,164,88,' + (.16 * amb) + ')' : 'none';
      op(c, 1 - g(.745, .76));
      op(N.go, 1 - g(.66, .675)); op(N.gc, g(.685, .70));
      // ---- inside the card
      const s = e(.09, .12), s3 = e(.20, .235);
      const cy = lerp(Hi / 2, 91, s3);
      op(N.tmA, 1 - g(.012, .04)); at(N.tmA, 18, Hi / 2 - 12);
      op(N.tk, g(.012, .04) * (1 - g(.09, .11))); at(N.tk, 18, Hi / 2 - 22);
      op(N.dw, g(.10, .12) * (1 - g(.20, .22))); at(N.dw, 18, cy - 10);
      op(N.lt1, g(.10, .12)); at(N.lt1, lerp(114, 24, s3), cy - 10);
      const sx = [lerp(Wi - 32 - 48 * s, Wi - 38, s3), lerp(Wi - 32 - 24 * s, Wi - 38, s3), lerp(Wi - 32, Wi - 38, s3)];
      const sg = g(.10, .12) * (1 - g(.20, .22));
      const so = [1, sg, sg], ton = [g(.125, .14), g(.135, .15), g(.145, .16)];
      N.sqs.forEach((q, i) => { op(q, so[i]); at(q, sx[i], cy - 7); op(q.on, ton[i]); });
      op(N.tmB, g(.225, .245)); at(N.tmB, 24, 20);
      N.seps.forEach((q, i) => op(q, i === 0 ? g(.225, .245) : g(.23, .25)));
      const a2 = g(.23, .245), a3 = g(.237, .252);
      op(N.r2t, a2); at(N.r2t, 24, 135 + 10 * (1 - a2)); op(N.r2s, a2); at(N.r2s, Wi - 38, 138 + 10 * (1 - a2)); op(N.r2s.on, g(.25, .26));
      op(N.r3t, a3); at(N.r3t, 24, 189 + 10 * (1 - a3)); op(N.r3s, a3); at(N.r3s, Wi - 38, 192 + 10 * (1 - a3));
      const t3 = g(.576, .584);
      op(N.r3s.on, t3); op(N.r3g, g(.26, .27) * (1 - amb) * (1 - t3)); op(N.r3a, amb * (1 - t3));
      op(N.stamp, g(.584, .59)); N.stamp.style.transform = 'rotate(-6deg) scale(' + lerp(1.8, 1, e(.584, .594)) + ')';
      at(N.tmC, 18, Hi / 2 - 10); at(N.sqC, Wi - 32, Hi / 2 - 7);
      // ---- question
      const qx = -416 * (1 - e(.33, .35) + e(.41, .43));
      at(N.q, QX + qx, QY); op(N.q, g(.33, .34) * (1 - g(.425, .43)));
      const sel = g(.372, .378);
      N.opts[0].sel.style.opacity = sel; N.opts[0].ck.style.opacity = sel;
      const ct = e(.35, .37);
      at(N.cur, lerp(1130, 940, ct), lerp(560, 352, ct) + Math.sin(ct * Math.PI) * 34, 'scale(' + (1 - .14 * (g(.368, .372) * (1 - g(.372, .378)))) + ')');
      op(N.cur, g(.347, .355) * (1 - g(.385, .395)));
      // ---- verdict
      at(N.vp, VX, VY + 28 * (1 - e(.45, .465)) + 14 * e(.625, .64)); op(N.vp, g(.45, .46) * (1 - g(.63, .64)));
      op(N.p1, 1 - g(.552, .562)); op(N.p2, g(.552, .562));
      const J = [g(.465, .472), g(.472, .479), g(.479, .486)], fl = g(.570, .576);
      N.vr.forEach((r, i) => {
        const v = i < 2 ? 1 - g(.556, .559) * (1 - g(.562 + .004 * i, .568 + .004 * i)) : 1;
        const ok = i < 2 ? J[i] * v : fl;
        op(r.k, ok); op(r.n, i === 2 ? J[2] * (1 - fl) : 0);
        if (i < 2) { op(r.j, J[i] * v); at(r.j, -6 * (1 - J[i] * v), 0); } else {
          op(r.jn, J[2] * (1 - fl)); at(r.jn, -6 * (1 - J[2]), 0);
          op(r.j, fl); at(r.j, -6 * (1 - fl), 0);
        }
      });
      [[N.f1, g(.52, .526)], [N.f2, g(.526, .532)]].forEach(([el, t]) => { op(el, t > 0 ? 1 : 0); el.style.clipPath = 'inset(0 ' + ((1 - t) * 100) + '% 0 0)'; });
      // chip flies to the third ticket square, measured from the card's own geometry
      if (!N.chipW) N.chipW = N.chip.offsetWidth || 150;
      const ft = e(.532, .552), tx = S4.x + 1 + (S4.w - 2) - 38 + 7, ty = S4.y + 1 + 192 + 7, sx0 = VX + 20 + 70, sy0 = VY + 266;
      const ccx = lerp(sx0, tx, ft), ccy = lerp(sy0, ty, ft) - Math.sin(ft * Math.PI) * 40;
      N.chip.style.transform = 'translate(' + (ccx - N.chipW / 2) + 'px,' + (ccy - 13) + 'px) scale(' + lerp(1, .3, ft) + ')';
      op(N.chip, g(.53, .536) * (1 - g(.548, .556)));
      // ---- parent
      const pb = L(PAR, PARC, e(.75, .775)), pa = e(.662, .685);
      N.par.style.width = pb.w + 'px'; N.par.style.height = pb.h + 'px';
      at(N.par, pb.x, pb.y, ' scale(' + lerp(.96, 1, pa) + ')'); op(N.par, g(.662, .685));
      op(N.pw, g(.686, .698) * (1 - g(.745, .76))); op(N.pc, g(.77, .782));
      N.ps.forEach((r, i) => {
        const t = e(.69 + .008 * i, .70 + .008 * i), tk = g(.708 + .005 * i, .715 + .005 * i);
        op(r, t); at(r, 0, 128 + i * 62 + 14 * (1 - t)); op(r.sq.on, tk);
      });
      N.pcs.style.opacity = 1;
      // ---- grand
      const ga = e(.745, .77);
      N.gr.style.width = GR.w + 'px'; N.gr.style.height = GR.h + 'px';
      at(N.gr, GR.x, GR.y, ' scale(' + lerp(.96, 1, ga) + ')'); op(N.gr, g(.745, .77));
      op(N.gr.t, g(.772, .785));
      const glow = g(.895, .93);
      N.gr.style.borderColor = mixc(NORM, GRN, glow);
      N.gr.style.boxShadow = glow > .01 ? '0 0 ' + (90 * glow) + 'px rgba(143,208,142,' + (.22 * glow) + ')' : 'none';
      N.gr.rows.forEach((r, i) => {
        const t = e(.78 + .005 * i, .79 + .005 * i), tk = g(.865 + .007 * i, .875 + .007 * i);
        op(r, t); at(r, 0, 128 + i * 62 + 14 * (1 - t)); op(r.sq.on, tk);
      });
      // ---- label
      let rt, rc;
      if (p < .662) { rt = b.y; rc = b.x + b.w / 2; } else { const t1 = e(.662, .69); rt = lerp(lerp(235, 225, t1), 162, e(.745, .765)); rc = lerp(438, 640, t1); }
      at(N.lab, rc - 300, rt - 40);
      const X = (a) => 1 - g(a, a + .008), I = (a) => g(a + .008, a + .016);
      const lv = [g(.012, .036) * X(.09), I(.09) * X(.20), I(.20) * X(.66), I(.66) * X(.76), I(.76)];
      const m = 1 - g(.90, .93);
      N.labs.forEach((el, i) => op(el, lv[i] * m));
    },
    caption(p) {
      if (p < .09) return 'Inside each idea: small pieces of work. One ticket.';
      if (p < .20) return 'Tickets add up to a done-when line: what finished means, in plain words.';
      if (p < .31) return 'Lines add up to an outcome. It is done only when every line is met.';
      if (p < .45) return 'When only you can decide, it asks. Once. With options.';
      if (p < .52) return 'Every turn ends with a verdict: each line judged, not guessed.';
      if (p < .66) return 'Not met? It files the fix itself and goes again.';
      if (p < .86) return 'Outcomes add up to bigger outcomes. Then bigger ones. Without limit.';
      return 'Your whole list. Built, the way you would build it.';
    }
  });
})();
