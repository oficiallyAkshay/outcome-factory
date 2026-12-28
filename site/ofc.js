// ofc('f2efe9'): the value of the site colour token of that name, read from tokens.css, for scripts that draw or mix colours.
// A name is the token's last part: --of-c-f2efe9, or one of the four named tokens below.
(function () {
  var NAMED = { '0d0c0a': '--of-ground', 'f2efe9': '--of-paper', '8a867d': '--of-stone', 'e0a458': '--of-amber' };
  var cache = {};
  window.ofc = function (h) {
    if (cache[h]) return cache[h];
    var v = getComputedStyle(document.documentElement).getPropertyValue(NAMED[h] || '--of-c-' + h).trim();
    return (cache[h] = v || '#' + h);
  };
})();
