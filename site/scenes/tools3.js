// Bring your own tools, small: one row of logo chips in the closing section.
(function () {
  var base = new URL('../assets/logos/', document.currentScript ? document.currentScript.src : location.href).href;
  var T = [['Linear', 'linear'], ['GitHub', 'github'], ['Claude Code', 'claude'], ['Codex', 'openai'], ['Gemini CLI', 'googlegemini'], ['Slack', 'slack']];
  var mk = function (tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt) e.textContent = txt; return e; };
  document.querySelectorAll('.tools-mini').forEach(function (box) {
    if (box.dataset.built) return; box.dataset.built = '1';
    box.appendChild(mk('p', 'tm-label', 'Bring your own tools'));
    var row = mk('div', 'tm-row');
    T.forEach(function (t) {
      var c = mk('span', 'tm-chip'); c.title = t[0];
      var i = mk('i', 'tm-logo'); i.style.setProperty('--m', 'url("' + base + t[1] + '.svg")'); i.setAttribute('aria-hidden', 'true');
      c.append(i, mk('span', 'tm-name', t[0]));
      row.appendChild(c);
    });
    var more = mk('span', 'tm-chip tm-more', '+ more soon'); more.title = 'Jira, GitLab, Cursor, Discord';
    row.appendChild(more);
    box.appendChild(row);
  });
})();
