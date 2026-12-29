import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { realFaults, REAL_BACK } from '../src/design-real.mjs';

const dir0 = () => mkdtempSync(join(tmpdir(), 'real-'));
const put = (dir, rel, body) => { const f = join(dir, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, body); };
const draw = (dir, id, html) => put(dir, `.report/design/${id}/index.html`, html);
const S = [{ id: 'main' }];

// A saved page with 14+ tokens.
const SAVED = '<html><body><header class="top nav"><a class="logo" id="brand">x</a></header><main class="board"><section class="card wide"><h1 class="title">T</h1><p class="note">n</p><button class="btn primary">Go</button></section><footer class="foot"></footer></main></body></html>';
const change = (extra = {}) => ({ path: 'change', today: [{ screen: 'main', page: 'saved/main.html' }], ...extra });
const withSaved = (dir, html = SAVED) => put(dir, 'saved/main.html', html);
const big = n => Buffer.alloc(n, 7);

test('a. a hand-written mock of a saved page is refused', () => {
  const d = dir0(); withSaved(d);
  draw(d, 'main', '<body><div class="box">hi</div></body>');
  const f = realFaults({ dir: d, screens: S, brief: change(), draw: {} });
  assert.equal(f.length, 1);
  assert.match(f[0].text, /^the page is a mock: it keeps \d+% of the running app's saved page saved\/main\.html\. Copy the saved page/);
});

test('a. a page rendered by a script is a mock too', () => {
  const d = dir0(); withSaved(d);
  draw(d, 'main', '<body><div id="app"></div><script>document.body.innerHTML="<header class=\\"top nav\\"></header>"</script></body>');
  assert.match(realFaults({ dir: d, screens: S, brief: change(), draw: {} })[0].text, /is a mock/);
});

test('a. a real page copied and changed a little passes', () => {
  const d = dir0(); withSaved(d);
  draw(d, 'main', SAVED.replace('Go', 'Start').replace('class="note"', 'class="note extra"'));
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: change(), draw: {} }), []);
});

test('a. does not apply to a new screen, a new path or a small saved page', () => {
  const d = dir0(); withSaved(d);
  draw(d, 'main', '<body><p>x</p></body>');
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: change({ today: [{ screen: 'main', page: 'saved/main.html', new: true }] }), draw: {} }), []);
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: { ...change(), path: 'new' }, draw: {} }), []);
  withSaved(d, '<body><p>a</p></body>');
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: change(), draw: {} }), []);
});

test('a missing drawn page or saved page gives no fault', () => {
  const d = dir0();
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: change(), draw: {} }), []);
  draw(d, 'main', '<body><p>x</p></body>');
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: change(), draw: undefined }), []);
});

test('b. a picture with no source is refused, and is fine once named, copied from today, tracked or the saved page', () => {
  const d = dir0();
  put(d, '.report/design/main/pic.png', big(40));
  draw(d, 'main', '<body><img src="pic.png"></body>');
  const f = realFaults({ dir: d, screens: S, brief: { path: 'new' }, draw: {} });
  assert.equal(f.length, 1);
  assert.match(f[0].text, /^pic\.png has no source\. Name in design\.content where it came from/);
  const ok = (draw_, tracked) => realFaults({ dir: d, screens: S, brief: { path: 'new' }, draw: draw_, tracked });
  assert.deepEqual(ok({ content: [{ file: 'pic.png', from: 'the running app, the avatar of the main screen' }] }), []);
  assert.deepEqual(ok({}, b => b.equals(big(40))), []);
  put(d, '.report/design/today/avatar.png', big(40));
  assert.deepEqual(ok({}), []);
});

test('b. a declared source that says it is made up, or is empty, is a fault that quotes it', () => {
  const d = dir0();
  put(d, '.report/design/main/pic.png', big(40));
  draw(d, 'main', '<body><img src="pic.png"></body>');
  for (const from of ['generated checker pattern', '', 'Placeholder']) {
    const f = realFaults({ dir: d, screens: S, brief: { path: 'new' }, draw: { content: [{ file: 'pic.png', from }] } });
    assert.equal(f.length, 1, from);
    assert.match(f[0].text, /made up or says nothing/);
    assert.ok(f[0].text.includes(JSON.stringify(from)));
  }
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: { path: 'new' }, draw: { content: [{ file: 'pic.png', from: 'a file of the repository: docs/a.png' }] } }), []);
});

test('b. finds pictures in css url(), a linked css, a style attribute, a script string, srcset and poster; ignores svg and http', () => {
  const d = dir0();
  for (const n of ['a', 'b', 'c', 'e', 'f', 'g']) put(d, `.report/design/main/${n}.png`, big(30));
  put(d, '.report/design/main/s.css', '.x{background:url(b.png)}');
  draw(d, 'main', '<link rel="stylesheet" href="s.css"><style>.y{background-image:url("a.png")}</style><div style="background:url(c.png)"></div>' +
    '<script>const p = "e.png";</script><img srcset="f.png 1x, https://x.test/z.png 2x" src="icon.svg"><video poster="g.png"></video><img src="https://x.test/h.png">');
  const f = realFaults({ dir: d, screens: S, brief: {}, draw: {} });
  assert.equal(f.length, 1);
  assert.match(f[0].text, /and 1 more have no source/);
  assert.equal(['a', 'b', 'c', 'e', 'f', 'g'].filter(n => f[0].text.includes(`${n}.png`)).length, 5);
  assert.ok(!f[0].text.includes('svg') && !f[0].text.includes('h.png'));
});

test('b. lists at most five files and then the count', () => {
  const d = dir0();
  draw(d, 'main', '<body>' + [1, 2, 3, 4, 5, 6, 7].map(n => `<img src="p${n}.jpg">`).join('') + '</body>');
  const f = realFaults({ dir: d, screens: S, brief: {}, draw: {} });
  assert.equal(f.length, 1);
  assert.match(f[0].text, /p5\.jpg and 2 more have no source/);
  assert.ok(!f[0].text.includes('p6.jpg'));
});

test('b. a data: picture over 1 KB needs a source; a small one and the saved page\'s own do not', () => {
  const d = dir0();
  const uri = n => `data:image/png;base64,${big(n).toString('base64')}`;
  draw(d, 'main', `<body><img src="${uri(3000)}"><img src="${uri(100)}"></body>`);
  const f = realFaults({ dir: d, screens: S, brief: {}, draw: {} });
  assert.equal(f.length, 1);
  assert.match(f[0].text, /has no source/);
  assert.match(f[0].text, /3000 bytes/);
  put(d, 'saved/main.html', `<body><img src="${uri(3000)}"></body>`);
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: change(), draw: {} }).filter(x => /source/.test(x.text)), []);
});

test('c. a conic or repeating gradient is refused on any path, and passes when the saved page has it or css is declared real', () => {
  const d = dir0();
  const css = 'background: repeating-linear-gradient(45deg, #ccc 0 10px, #fff 10px 20px)';
  draw(d, 'main', `<style>.a{${css}}</style><body></body>`);
  for (const path of ['new', 'audit', undefined]) {
    const f = realFaults({ dir: d, screens: S, brief: { path }, draw: {} });
    assert.equal(f.length, 1);
    assert.match(f[0].text, /^a made-up pattern stands in as a background \(repeating-linear-gradient\(45deg, #ccc 0 10px, #fff 10px 20px\)\)\. Show the app's real or test content$/);
  }
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: { path: 'new' }, draw: { content: [{ file: 'css', from: 'copied from the running app css' }] } }), []);
  assert.equal(realFaults({ dir: d, screens: S, brief: { path: 'new' }, draw: { content: [{ file: 'css', from: 'placeholder' }] } }).length, 1);
  put(d, 'saved/main.html', `<style>.q{${css.replace(/ /g, '  ')}}</style>${SAVED}`);
  draw(d, 'main', `<style>.a{${css}}</style>${SAVED}`);
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: change(), draw: {} }), []);
});

test('c. layered gradients are refused only for a change; a page of the app\'s own gradients passes', () => {
  const d = dir0();
  const layer = 'background: linear-gradient(red, blue), radial-gradient(#fff, #000)';
  draw(d, 'main', `<style>.a{${layer}}</style>${SAVED}`);
  withSaved(d);
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: { path: 'new' }, draw: {} }), []);
  const f = realFaults({ dir: d, screens: S, brief: change(), draw: {} });
  assert.equal(f.length, 1);
  assert.match(f[0].text, /made-up pattern/);
  withSaved(d, `<style>.z{${layer};}</style>${SAVED}`);
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: change(), draw: {} }), []);
  // one plain gradient is fine anywhere
  draw(d, 'main', '<style>.a{background:linear-gradient(red,blue)}</style><body></body>');
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: { path: 'new' }, draw: {} }), []);
});

test('c. also reads the shared css', () => {
  const d = dir0();
  put(d, '.report/design/shared/base.css', 'body{background:conic-gradient(red,blue)}');
  draw(d, 'main', '<body></body>');
  assert.match(realFaults({ dir: d, screens: S, brief: {}, draw: {} })[0].text, /made-up pattern/);
});

test('a declared app render passes whole: copied page, today picture named in content', () => {
  const d = dir0(); withSaved(d);
  put(d, '.report/design/main/render.png', big(50));
  draw(d, 'main', SAVED.replace('</main>', '<img src="render.png"></main>'));
  assert.equal(realFaults({ dir: d, screens: S, brief: change(), draw: {} }).length, 1);
  assert.deepEqual(realFaults({ dir: d, screens: S, brief: change(), draw: { content: [{ file: '.report/design/main/render.png', from: 'a render of the running app' }] } }), []);
});

test('faults come worst first per screen', () => {
  const d = dir0(); withSaved(d);
  draw(d, 'main', '<style>.a{background:conic-gradient(red,blue)}</style><img src="x.png">');
  const f = realFaults({ dir: d, screens: S, brief: change(), draw: {} });
  assert.deepEqual(f.map(x => /mock/.test(x.text) ? 'a' : /source/.test(x.text) ? 'b' : 'c'), ['a', 'b', 'c']);
});

test('REAL_BACK is one plain message', () => {
  const m = REAL_BACK([{ screen: 'main', text: 'the page is a mock' }, { screen: 'list', text: 'x.png has no source' }]);
  assert.match(m, /refused before a review/);
  assert.match(m, /\n- main: the page is a mock\n- list: x\.png has no source\n/);
  assert.match(m, /end blocked, say so and name what is missing in needs\. Then take the pictures of the changed screens again and send the whole RESULT line again\.$/);
});
