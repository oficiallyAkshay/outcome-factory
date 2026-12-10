/* Enhances ul.kinds in place: 18 kinds with icons, stagger-in on scroll. Without JS the plain grid stands. */
(function () {
  var ul = document.querySelector('ul.kinds');
  if (!ul) return;
  var K = [
    ['A software product', 'ten teams pay for it.', '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01"/>'],
    ['A mobile app', 'it is in the store and the reviews are kind.', '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/>'],
    ['An online shop', 'the first order ships.', '<path d="M5 8h14l-1 12H6z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>'],
    ['A book', 'the draft is with an editor.', '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h11"/>'],
    ['A course', 'the first class is full.', '<path d="M2 9l10-5 10 5-10 5z"/><path d="M6 11.5V16c3 2 9 2 12 0v-4.5"/>'],
    ['A newsletter', '500 people read issue one.', '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>'],
    ['A podcast', 'a stranger listens to episode one.', '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'],
    ['A research report', 'every claim has a source.', '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>'],
    ['A pitch deck', 'no question in the room stumps you.', '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M12 16v4M8 20h8M7 12l3-3 3 2 4-4"/>'],
    ['A hiring round', 'the new person has a desk and a plan.', '<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>'],
    ['A move to a new city', 'the boxes are unpacked.', '<path d="M12 21s-6-5.5-6-11a6 6 0 0 1 12 0c0 5.5-6 11-6 11z"/><circle cx="12" cy="10" r="2"/>'],
    ['Household chores', 'the week runs without a reminder.', '<path d="M4 7l2 2 3-3M12 8h8M4 16l2 2 3-3M12 17h8"/>'],
    ['Taxes', 'filed, with every receipt found.', '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01"/>'],
    ['A wedding', 'every guest has a seat.', '<circle cx="12" cy="15" r="5"/><path d="M9.5 6l2.5-3 2.5 3-2.5 3z"/>'],
    ['A trip', 'the bags are packed and the hotel expects you.', '<rect x="4" y="8" width="16" height="12" rx="2"/><path d="M9 8V6a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M4 13h16"/>'],
    ['A home renovation', 'the dust is gone and the tap works.', '<path d="M4 11l8-7 8 7M6 10v10h12V10M10 20v-5h4v5"/>'],
    ['A side business', 'it pays for itself.', '<path d="M12 20v-8"/><path d="M12 12c0-4 3-6 7-6 0 4-3 6-7 6z"/><path d="M12 15c0-3-2-5-6-5 0 3 2 5 6 5z"/>'],
    ['Your own list', 'you say so.', '<path d="M4 20l1-4L16 5l3 3L8 19z"/><path d="M14 7l3 3"/>']
  ];
  var html = K.map(function (k, i) {
    var last = i === K.length - 1;
    return '<li' + (last ? ' class="own"' : '') + ' style="--i:' + i + '">' +
      '<span class="kt" aria-hidden="true"></span>' +
      '<svg class="ki" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + k[2] + '</svg>' +
      '<b>' + k[0] + '</b>' +
      '<span class="kd"><i>Done when</i>' + k[1] + '</span></li>';
  }).join('');
  ul.innerHTML = html;
  ul.classList.add('kx');
  var show = function () { ul.classList.add('in'); };
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (es) {
      if (es.some(function (e) { return e.isIntersecting; })) { show(); io.disconnect(); }
    }, { threshold: 0.08 });
    io.observe(ul);
    setTimeout(function () { if (ul.getBoundingClientRect().top < innerHeight) show(); }, 1200);
  } else show();
})();
