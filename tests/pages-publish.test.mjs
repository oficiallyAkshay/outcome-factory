// The Pages workflow publishes the homepage, What's new and what they load, never the design labs or earlier homepages in site/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const site = join(root, 'site');
const workflow = readFileSync(join(root, '.github/workflows/pages.yml'), 'utf8');

function siteFiles(dir = site, base = '') {
  return readdirSync(dir).flatMap((n) => {
    const rel = base ? `${base}/${n}` : n;
    return statSync(join(dir, n)).isDirectory() ? siteFiles(join(dir, n), rel) : [rel];
  });
}

// The file list of the `cp --parents ... ../_site/` step, with its globs expanded against site/.
function publishedFiles() {
  const m = workflow.match(/cp --parents([\s\S]*?)\.\.\/_site\//);
  assert.ok(m, 'the workflow copies a file list into _site');
  const patterns = m[1].replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean);
  const all = siteFiles();
  const out = new Set();
  for (const p of patterns) {
    const re = new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$');
    const hits = all.filter((f) => re.test(f));
    assert.ok(hits.length > 0, `${p} matches a file in site/`);
    hits.forEach((f) => out.add(f));
  }
  return out;
}

const isLocal = (u) => u && !/^(https?:|data:|#|mailto:|\/\/)/.test(u);
const clean = (u) => u.split(/[?#]/)[0];

// Every local file the homepage loads: HTML src/href/srcset, CSS url(), module imports, and asset names in scripts.
function loadedFiles() {
  const seen = new Set();
  const queue = ['index.html'];
  const add = (from, ref) => {
    if (!isLocal(ref)) return;
    const rel = posix.normalize(posix.join(posix.dirname(from), clean(ref)));
    if (!seen.has(rel)) queue.push(rel);
  };
  while (queue.length) {
    const f = queue.shift();
    if (seen.has(f)) continue;
    seen.add(f);
    if (f === 'numbers.json' || f === 'notes.json') continue; // written by the workflow: numbers branch, latest release
    const path = join(site, f);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    if (f.endsWith('.html')) {
      for (const [, u] of text.matchAll(/\s(?:src|href)="([^"]+)"/g)) add(f, u);
      for (const [, set] of text.matchAll(/srcset="([^"]+)"/g)) set.split(',').forEach((s) => add(f, s.trim().split(/\s+/)[0]));
    }
    if (f.endsWith('.css')) for (const [, u] of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) add(f, u);
    if (f.endsWith('.js') || f.endsWith('.mjs')) {
      for (const [, u] of text.matchAll(/(?:import\s[^'"]*|import\()\s*['"]([^'"]+)['"]/g)) add(f, u);
      for (const [, u] of text.matchAll(/fetch\(\s*['"]([^'"]+)['"]/g)) add('index.html', u); // fetch resolves against the page
      // Scripts build asset addresses from a base folder plus a name: find the name anywhere under assets/.
      for (const [, name] of text.matchAll(/['"]([\w.-]+\.(?:jpg|png|webp|svg))['"]/g)) {
        const hit = siteFiles().filter((x) => x.startsWith('assets/') && x.endsWith('/' + name));
        assert.ok(hit.length > 0, `${f} names ${name}, which is in site/assets`);
        hit.forEach((h) => { if (!seen.has(h)) queue.push(h); });
      }
      for (const [, dir] of text.matchAll(/url\(assets\/(\w+)\/\$\{/g)) {
        siteFiles().filter((x) => x.startsWith(`assets/${dir}/`)).forEach((h) => { if (!seen.has(h)) queue.push(h); });
      }
    }
  }
  seen.delete('numbers.json');
  seen.delete('notes.json');
  return seen;
}

test('every file the homepage loads is published', () => {
  const published = publishedFiles();
  const missing = [...loadedFiles()].filter((f) => !published.has(f));
  assert.deepEqual(missing, []);
});

test('the lab pages and earlier homepages are not published', () => {
  const published = publishedFiles();
  const pages = [...published].filter((f) => f.endsWith('.html'));
  assert.deepEqual(pages.sort(), ['index.html', 'whats-new.html']);
  for (const lab of ['next.html', 'kit.html', 'snapshot.html', 'vision.html', 'hero2.html', 'v3.html', 'story.js', 'facts.mjs', 'facts.json', 'method.json']) {
    assert.ok(!published.has(lab), `${lab} stays out`);
  }
});

test('the Pages upload takes the published folder, not site/', () => {
  assert.match(workflow, /upload-pages-artifact@[\s\S]*?path:\s*_site\b/);
  assert.match(workflow, /if \[ -f numbers\.json \]; then cp numbers\.json \.\.\/_site\/; fi/);
  assert.match(workflow, /if \[ -f notes\.json \]; then cp notes\.json \.\.\/_site\/; fi/);
});
