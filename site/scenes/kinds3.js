// Kinds v3: an editorial bento of range. Eight plain tiles, each an icon, a kind and one outcome in the person's words.
(function () {
  var host = document.querySelector('.kb');
  if (!host || host.dataset.built) return;
  host.dataset.built = '1';
  var ico = {
    code: '<rect x="6" y="10" width="44" height="36" rx="6"/><path d="M6 20h44"/><path d="M22 28l-6 5 6 5M34 28l6 5-6 5"/>',
    rocket: '<path d="M28 6c9 6 13 16 11 28H17C15 22 19 12 28 6z"/><circle cx="28" cy="22" r="4"/><path d="M17 30l-7 8 9-1M39 30l7 8-9-1"/><path d="M24 40v8M32 40v8"/>',
    call: '<path d="M14 8h8l4 10-5 3c2 6 6 10 12 13l3-5 10 4v8c0 2-2 4-4 4C25 44 12 31 10 12c0-2 2-4 4-4z"/><path d="M34 8c6 1 11 6 12 12M34 15c3 1 5 3 6 6"/>',
    find: '<path d="M8 46V12M8 46h22"/><path d="M14 38l7-8 6 5 8-12"/><circle cx="38" cy="30" r="9"/><path d="M45 37l7 7"/>',
    book: '<path d="M28 14c-5-4-12-5-20-4v32c8-1 15 0 20 4 5-4 12-5 20-4V10c-8-1-15 0-20 4z"/><path d="M28 14v32"/>',
    data: '<ellipse cx="28" cy="14" rx="18" ry="6"/><path d="M10 14v14c0 3 8 6 18 6s18-3 18-6V14"/><path d="M10 28v14c0 3 8 6 18 6s18-3 18-6V28"/>',
    branch: '<circle cx="16" cy="12" r="5"/><circle cx="16" cy="44" r="5"/><circle cx="42" cy="22" r="5"/><path d="M16 17v22"/><path d="M42 27c0 9-10 8-22 14"/>',
    cap: '<path d="M28 10L4 22l24 12 24-12z"/><path d="M14 28v10c0 4 7 8 14 8s14-4 14-8V28"/><path d="M52 22v14"/>'
  };
  var T = [
    ['Software', 'Ship my budgeting app.', 'code', '#7fb0ff', 2],
    ['Product', 'Launch a paid app for freelancers.', 'rocket', '#6fd6c4'],
    ['Business', 'Book ten sales calls a month.', 'call', '#d9c9a3'],
    ['Research', 'Find out why churn rose.', 'find', '#7fb0ff'],
    ['Writing', 'Turn 200 voice notes into a book.', 'book', '#c59bff'],
    ['Data', 'Clean five years of messy books.', 'data', '#8fd08e'],
    ['Engineering', 'Move us off the old framework.', 'branch', '#f08fb0'],
    ['Teaching', 'Build the course I keep promising.', 'cap', '#6fd6c4', 2]
  ];
  var tiles = T.map(function (t, i) {
    var d = document.createElement('figure');
    d.className = 'kt' + (t[4] === 2 ? ' kt2' : '');
    d.style.setProperty('--tint', t[3]);
    d.style.setProperty('--d', (i * 70) + 'ms');
    d.innerHTML = '<svg class="kt-ico" viewBox="0 0 56 56" width="56" height="56" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ico[t[2]] + '</svg><figcaption><span class="kt-kind"></span><q class="kt-q"></q></figcaption>';
    d.querySelector('.kt-kind').textContent = t[0];
    d.querySelector('.kt-q').textContent = t[1];
    host.appendChild(d);
    return d;
  });
  var cap = document.createElement('p');
  cap.className = 'kb-cap';
  cap.textContent = 'If you can say what done looks like, it can be an outcome.';
  host.parentNode.appendChild(cap);

  if (matchMedia('(prefers-reduced-motion: reduce)').matches || !('IntersectionObserver' in window)) return;
  host.classList.add('armed');
  new IntersectionObserver(function (es, io) {
    if (es.some(function (e) { return e.isIntersecting; })) { host.classList.add('in'); io.disconnect(); }
  }, { threshold: 0.15 }).observe(host);
})();
