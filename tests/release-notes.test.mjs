// At release, the note of each feature merged since the newest tag (here and in the app) is stamped with the new version,
// put at the top of the release text, and added on top of the one notes feed. A patch release adds nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { buildRelease, appNotes, rewritten, warning, heldWarning, outcomeStates, outcomeOf, REWRITES } from '../scripts/release-notes.mjs';
import { titleFaults, noteFaults, DEVELOPER } from '../scripts/plain-note.mjs';
import { validate, SCHEMAS } from '../src/schema.mjs';

const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const pulls = [
  { number: 190, merged_at: '2026-12-11T05:00:00Z', body: 'Adds export.\n\nKind: feature\nTitle: Export a board\nNote: Export a board as CSV\nPicture: .github/notes/export.svg\n'
    + 'Steps: [{"target": "#board-menu", "text": "Open the board menu.", "until": "click"}, {"target": "[data-action=export]", "text": "Pick Export as CSV."}]\nAudience: app' },
  { number: 191, merged_at: '2026-12-11T06:00:00Z', body: 'Kind: fix' },
  { number: 192, merged_at: '2026-12-11T07:00:00Z', body: 'Kind: feature\nTitle: See every run\nNote: Open a list of every run\nStill: https://example.com/runs.png\nMotion failed: no display' },
  { number: 193, merged_at: '2026-12-11T04:00:00Z', body: 'Kind: feature' }, // merged before the notes rule: no note, no entry
];
const appPulls = [{ number: 40, merged_at: '2026-12-11T06:30:00Z', body: 'Kind: feature\nTitle: Pick a theme\nNote: Pick a theme\nMotion: https://example.com/theme.mp4' }];
const carried = [{ version: '0.4.0', date: '2026-12-09', title: 'Use older power', sentence: 'Older power' },
  { version: '0.3.0', date: '2026-12-01', title: 'See a still', sentence: 'An older still', picture: 'https://example.com/old.png' },
  { version: '0.2.0', date: '2026-11-20', title: 'See a motion', sentence: 'An older motion' }];
const old = { entries: carried }; // the feed of the release before, in the one shape every published feed has

test('a feed entry built from a pull request holds its title, sentence and picture, and carries no steps even when the body has a Steps line', () => {
  const r = buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', pulls: pulls.slice(0, 1) });
  assert.deepEqual(r.feed.entries, [{ version: '0.5.0', date: '2026-12-11', title: 'Export a board', sentence: 'Export a board as CSV',
    picture: 'https://github.com/o/r/releases/download/v0.5.0/note-190-export.svg' }]);
  assert.equal('steps' in r.feed.entries[0], false);
  assert.deepEqual(r.assets, [{ path: '.github/notes/export.svg', name: 'note-190-export.svg' }], 'the committed picture becomes a release asset');
  assert.deepEqual(validate('notes', r.feed), []);
});

test('the release text puts the notes first under their version, and the feed gains them on top, newest first, each a title and a sentence with no audience', () => {
  const r = buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', pulls, appPulls, feed: old });
  assert.equal(r.text, [
    "## What's new in v0.5.0", '',
    '- **See every run.** Open a list of every run [Picture](https://example.com/runs.png)',
    '- **Pick a theme.** Pick a theme',
    '- **Export a board.** Export a board as CSV [Picture](https://github.com/o/r/releases/download/v0.5.0/note-190-export.svg)', ''].join('\n'));
  assert.doesNotMatch(r.text, /App:|Developer:/);
  assert.deepEqual(r.feed.entries.map(e => [e.version, e.title, e.sentence, e.picture]), [
    ['0.5.0', 'See every run', 'Open a list of every run', 'https://example.com/runs.png'],
    ['0.5.0', 'Pick a theme', 'Pick a theme', undefined], // a motion is no picture: a picture never moves
    ['0.5.0', 'Export a board', 'Export a board as CSV', 'https://github.com/o/r/releases/download/v0.5.0/note-190-export.svg'],
    ...carried.map(e => [e.version, e.title, e.sentence, e.picture])]);
  assert.deepEqual(r.feed.entries.slice(3), carried, 'the feed before is carried as it is');
  assert.ok(r.feed.entries.every(e => !('audience' in e)), 'no entry carries an audience');
  assert.ok(r.feed.entries.slice(0, 3).every(e => e.date === '2026-12-11'));
  assert.deepEqual(r.assets, [{ path: '.github/notes/export.svg', name: 'note-190-export.svg' }]);
  assert.deepEqual(validate('notes', r.feed), []);
});

test('a committed picture missing from the checkout leaves the entry with no picture, never a dead link', () => {
  const r = buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', pulls: pulls.slice(0, 1), exists: () => false });
  assert.equal('picture' in r.feed.entries[0], false);
  assert.deepEqual(r.assets, []);
  assert.equal(r.text, "## What's new in v0.5.0\n\n- **Export a board.** Export a board as CSV\n");
});

test('a patch release adds nothing to the feed and no notes to the release text', () => {
  const r = buildRelease({ repo: 'o/r', version: '0.4.1', date: '2026-12-11', pulls, appPulls, feed: old });
  assert.deepEqual([r.text, r.feed, r.assets, r.held], ['', { entries: carried }, [], []]);
  assert.deepEqual(buildRelease({ repo: 'o/r', version: '0.4.1', date: '2026-12-11' }).feed, { entries: [] });
});

test('a line the feed repeats keeps only its oldest entry, the release that shipped it', () => {
  const e = (version, sentence) => ({ version, date: '2026-12-11', sentence });
  const feed = { entries: [e('0.10.0', 'Stop sign'), e('0.9.0', 'Stop sign'), e('0.8.0', 'Notes route'), e('0.7.0', 'Notes route')] };
  const want = [['0.9.0', 'Stop sign'], ['0.7.0', 'Notes route']];
  assert.deepEqual(buildRelease({ repo: 'o/r', version: '0.10.3', date: '2026-12-12', feed }).feed.entries.map(x => [x.version, x.sentence]), want);
  const minor = buildRelease({ repo: 'o/r', version: '0.11.0', date: '2026-12-12', pulls: pulls.slice(1, 2), feed });
  assert.deepEqual(minor.feed.entries.map(x => [x.version, x.sentence]), want);
});

test('the feed shape is schemas/notes.json and the schema refuses a bad entry', () => {
  assert.equal(SCHEMAS.notes.$id, 'notes');
  const e = carried[1], step = { target: '#x', text: 'Open it.' };
  for (const bad of [{ ...e, version: '0.4' }, { ...e, audience: 'app' }, { ...e, title: '' }, { ...e, date: '9 Dec' }, { ...e, sentence: '' },
    { ...e, line: 'x' }, { ...e, media: { kind: 'none' } }, { ...e, picture: '.github/notes/a.svg' }, { ...e, steps: [] },
    { ...e, steps: [{ target: '#x' }] }, { ...e, steps: [{ ...step, until: '' }] }, { ...e, steps: [{ ...step, extra: 1 }] }, { ...e, extra: 1 }])
    assert.ok(validate('notes', { entries: [bad] }).length > 0, JSON.stringify(bad));
  assert.deepEqual(validate('notes', { entries: [{ ...e, steps: [step, { ...step, until: 'click' }] }] }), []);
});

test('app notes are read from the annotated tags under refs/app-notes/ merged after the newest tag', () => {
  const refs = [{ ref: 'refs/app-notes/20261211T031000Z-40', sha: 'a' }, { ref: 'refs/app-notes/20261211T031255Z-41', sha: 'b' }, { ref: 'refs/app-notes/junk', sha: 'c' }];
  const msg = { a: 'Note: Old', b: 'Title: Pick a theme\nNote: Pick a theme\nMotion: https://example.com/theme.mp4' };
  const got = appNotes(refs, '2026-12-11T03:12:54Z', sha => msg[sha]);
  assert.deepEqual(got.map(p => [p.number, p.merged_at]), [[41, '2026-12-11T03:12:55Z']]);
  const r = buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', appPulls: got });
  assert.deepEqual(r.feed.entries, [{ version: '0.5.0', date: '2026-12-11', title: 'Pick a theme', sentence: 'Pick a theme' }]);
  const drawn = appNotes([{ ref: 'refs/app-notes/20261211T031255Z-42', sha: 'd' }], '2026-12-11T03:12:54Z',
    () => 'Title: Pick a theme\nNote: Pick a theme\nPicture: https://example.com/theme.svg\nSteps: [{"target": "#theme", "text": "Pick a theme."}]');
  assert.deepEqual(buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', appPulls: drawn }).feed.entries[0],
    { version: '0.5.0', date: '2026-12-11', title: 'Pick a theme', sentence: 'Pick a theme', picture: 'https://example.com/theme.svg' });
});

test('a repeated title keeps only its oldest entry, and a feature with "No note" adds nothing', () => {
  const feed = { entries: [{ version: '0.4.0', date: '2026-12-10', title: 'Export a board', line: 'Export a board as CSV', media: { kind: 'none' } }] };
  const again = { number: 194, merged_at: '2026-12-11T08:00:00Z', body: 'Kind: feature\nTitle: export a board\nNote: Export a board as a PDF\nMotion: https://example.com/a.gif' };
  const dev = { number: 195, merged_at: '2026-12-11T09:00:00Z', body: 'Kind: feature\nNo note: a new API route' };
  const r = buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', pulls: [again, dev], feed });
  assert.deepEqual(r.feed.entries.map(e => [e.version, e.title]), [['0.4.0', 'Export a board']]);
});

test('the release workflow writes the notes and feed and puts them in the release, the notes above the generated list', () => {
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /node scripts\/release-notes\.mjs --repo "\$GITHUB_REPOSITORY" --version "\$ver" "\$\{tagv\[@\]\}"/);
  assert.match(wf, /gh release create "\$v" [^\n]*notes\.json notes-assets\/\*[^\n]*--notes-file release-notes\.md --generate-notes/);
  assert.match(wf, /RELEASE_PATHS: '[^']*scripts\/release-notes\.mjs/);
});

test('the schema requires a title on every feed entry', () => {
  const { title, ...untitled } = carried[1];
  assert.ok(validate('notes', { entries: [untitled] }).some(e => e.path === '$.entries[0].title'), 'an entry with no title is refused');
});

// The next feed built from a copy of the published v0.29.4 feed plus scripts/note-rewrites.json.
const published = JSON.parse(read('tests/fixtures/notes-v0.29.4.json'));
const next = buildRelease({ repo: 'o/r', version: '0.29.5', date: '2026-12-12', feed: published }).feed;
const atLeast = (v, min) => { const [a, b] = v.split('.').map(Number), [c, d] = min.split('.').map(Number); return a > c || (a === c && b >= d); };

test('every carried note from 0.12.0 on has a title and one sentence that pass the plain-writing rules', () => {
  assert.deepEqual(validate('notes', next), []);
  const recent = next.entries.filter(e => atLeast(e.version, '0.12.0'));
  assert.ok(recent.length >= 10, `${recent.length} entries from 0.12.0 on`);
  for (const e of recent) {
    assert.ok(e.title, `${e.version} "${e.sentence}" has a title`);
    assert.deepEqual(titleFaults(e.title), [], `${e.version} title "${e.title}"`);
    assert.deepEqual(noteFaults(e.sentence), [], `${e.version} sentence "${e.sentence}"`);
  }
});

test('the built feed holds each feature once and no note about What\'s new, the changelog or the notes feed', () => {
  const key = s => s.toLowerCase();
  const titles = next.entries.map(e => key(e.title));
  assert.equal(new Set(titles).size, titles.length, `repeated titles: ${titles}`);
  for (const feature of [/chat tab/i, /done report/i, /settings > statuses|tracker's statuses/i])
    assert.equal(next.entries.filter(e => feature.test(`${e.title} ${e.sentence}`)).length, 1, `one note for ${feature}`);
  for (const e of next.entries) {
    assert.doesNotMatch(`${e.title} ${e.sentence}`, /changelog|what['’]?s new|what is new|notes feed|release notes|\/api\//i, `${e.version} "${e.sentence}"`);
    assert.doesNotMatch(e.sentence, DEVELOPER, `${e.version} "${e.sentence}" is felt only by a developer`);
  }
  assert.ok(next.entries.some(e => e.version === '0.18.0' && /Chat tab/.test(e.sentence)), 'a repeat merges into its oldest entry');
});

// The release after v0.31.0: a copy of its published feed, whose 0.31.0 entry has no title, and the app note recorded
// after it with no title (app pull request 144). Release 0.32.0 stopped on both ('title: missing').
const published31 = JSON.parse(read('tests/fixtures/notes-v0.31.0.json'));
const frames = { ref: 'refs/app-notes/20261212T181642Z-144', sha: 'c16e', message: 'Note: You can put a named frame around cards on a work stream graph, then move it with its cards, resize it, drop cards in or out, and remove it.\nMotion: https://example.com/frames.webm\n' };
const after31 = rewrites => buildRelease({ repo: 'o/r', version: '0.32.0', date: '2026-12-12', feed: published31, rewrites,
  appPulls: appNotes([frames], '2026-12-12T18:15:38Z', () => frames.message) }).feed;

test('the release after v0.31.0 gives its untitled 0.31.0 entry and new app note a title; without the rewrites the carried entry stops it and the app note is left out', () => {
  const feed = after31(REWRITES);
  assert.deepEqual(validate('notes', feed), []);
  assert.deepEqual(feed.entries.slice(0, 2).map(e => [e.version, e.title]), [['0.32.0', 'Frame cards on the graph'], ['0.31.0', 'Add a note to a card']]);
  for (const e of feed.entries.filter(e => atLeast(e.version, '0.12.0'))) {
    assert.deepEqual(titleFaults(e.title), [], `${e.version} title "${e.title}"`);
    assert.deepEqual(noteFaults(e.sentence), [], `${e.version} sentence "${e.sentence}"`);
  }
  const without = REWRITES.filter(r => r.app === undefined && r.version !== '0.31.0');
  assert.deepEqual(validate('notes', after31(without)).map(e => `${e.path}: ${e.message}`), ['$.entries[0].title: missing']);
  assert.equal(after31(without).entries[0].version, '0.31.0', 'the untitled app note 144 is left out, not published');
});

// The app note recorded after the frames note (app pull request 147), about What's new itself with a raster still: the guide
// forbids a note about What's new, and release 0.32.0 stopped on its missing title.
const whatsNew = { ref: 'refs/app-notes/20261212T183011Z-147', sha: '4e62', message: "Note: After an update, What's new shows each new feature as a large card with its picture, grouped by the day it shipped, and Show me walks you to it in the app.\n"
  + 'Still: https://example.com/note-147-whats-new-cards.png\nMotion failed: no browser automation to record the walkthrough.\n' };

test('the v0.32.0 release from the v0.31.0 feed and app notes 144 and 147 fits the schema, every entry titled, with no note about What\'s new', () => {
  const notes = [frames, whatsNew], message = sha => notes.find(n => n.sha === sha).message;
  const feed = buildRelease({ repo: 'o/r', version: '0.32.0', date: '2026-12-12', feed: published31,
    appPulls: appNotes(notes, '2026-12-12T18:15:38Z', message) }).feed;
  assert.deepEqual(validate('notes', feed), []);
  assert.ok(feed.entries.every(e => e.title), 'every entry has a title');
  assert.deepEqual(feed.entries.filter(e => /what's new/i.test(`${e.title} ${e.sentence}`)), [], 'no entry about What\'s new');
  assert.deepEqual(feed.entries.filter(e => e.version === '0.32.0').map(e => e.title), ['Frame cards on the graph']);
});

test('every rewrite matches an entry of a published feed or a recorded app note, so none is a dead key', () => {
  const lines = [...published.entries.map(e => `${e.version} ${e.line}`), ...[published31, published374, published696].flatMap(f => f.entries.map(e => `${e.version} ${e.sentence}`)),
    ...[[144, frames], [147, whatsNew], [151, undo]].map(([n, a]) => `app ${n} ${a.message.split('\n')[0].slice('Note: '.length)}`)];
  for (const r of REWRITES.filter(w => w.line)) assert.ok(lines.includes(`${r.app === undefined ? r.version : `app ${r.app}`} ${r.line}`), `${r.version ?? r.app} "${r.line}"`);
  const again = buildRelease({ repo: 'o/r', version: '0.29.6', date: '2026-12-13', feed: next }).feed;
  assert.deepEqual(JSON.parse(JSON.stringify(again).replaceAll('/download/v0.29.6/', '/download/v0.29.5/')), next,
    'a feed already rewritten is carried as it is, each rewrite picture linked again as an asset of the new release');
});

// The app note recorded after the What's new note (app pull request 151), with only a Note line: every release after
// pull request 283 stopped on its missing title until a rewrite gave it one.
const undo = { ref: 'refs/app-notes/20261212T184536Z-151', sha: '9b51', message: "Note: Press Cmd+Z on a work stream's graph to undo frame, note, size and card changes, one step at a time, with a removed frame coming back with its cards.\n" };

test('app note 151 takes its title and sentence from its rewrite, both passing the plain-writing rules', () => {
  const notes = [frames, whatsNew, undo], message = sha => notes.find(n => n.sha === sha).message;
  const r = buildRelease({ repo: 'o/r', version: '0.32.0', date: '2026-12-12', feed: published31, appPulls: appNotes(notes, '2026-12-12T18:15:38Z', message) });
  assert.deepEqual(validate('notes', r.feed), []);
  assert.deepEqual(r.skipped, []);
  const e = r.feed.entries[0];
  assert.equal(e.title, 'Undo changes on the graph');
  assert.deepEqual(titleFaults(e.title), []);
  assert.deepEqual(noteFaults(e.sentence), [], e.sentence);
});

test('a new untitled app note with no rewrite is left out with a warning naming its app pull request, and the feed still fits the schema', () => {
  const r = buildRelease({ repo: 'o/r', version: '0.32.0', date: '2026-12-12', feed: published31, rewrites: REWRITES.filter(w => w.app !== 151),
    appPulls: appNotes([undo], '2026-12-12T18:15:38Z', () => undo.message) });
  assert.deepEqual(validate('notes', r.feed), []);
  assert.deepEqual(r.feed.entries.filter(e => e.version === '0.32.0'), [], 'the untitled note is not in the feed');
  assert.equal(r.text, '');
  assert.deepEqual(r.skipped, [151]);
  assert.match(warning(r.skipped), /app pull request 151 .*no title/);
  const titled = buildRelease({ repo: 'o/r', version: '0.32.0', date: '2026-12-12', feed: published31, rewrites: REWRITES.filter(w => w.app !== 151),
    appPulls: appNotes([undo], '2026-12-12T18:15:38Z', () => `Title: Undo on the graph\n${undo.message}`) });
  assert.deepEqual(titled.feed.entries[0].title, 'Undo on the graph', 'a titled app note still goes in');
  assert.deepEqual(titled.skipped, []);
});

// The five benchmark notes of 0.12 to 0.20 (docs/design/illustrations/notes.json): a rewrite gives each its drawn picture
// and walkthrough steps, and the release uploads each picture as its own asset.
const bench = JSON.parse(read('docs/design/illustrations/notes.json'));

test('a rewrite can set a picture and steps, and the entry gains both, its picture uploaded as a release asset', () => {
  const steps = [{ target: '#x', text: 'Open it.', until: 'click' }];
  const rewrites = [{ version: '0.4.0', line: 'Older power', picture: 'docs/design/illustrations/jira.svg', steps }];
  assert.deepEqual(rewritten(old.entries[0], rewrites),
    { version: '0.4.0', date: '2026-12-09', title: 'Use older power', sentence: 'Older power', picture: 'docs/design/illustrations/jira.svg', steps });
  const r = buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', feed: old, rewrites });
  assert.deepEqual(r.feed.entries[0], { ...carried[0], picture: 'https://github.com/o/r/releases/download/v0.5.0/note-0.4.0-jira.svg', steps });
  assert.deepEqual(r.assets, [{ path: 'docs/design/illustrations/jira.svg', name: 'note-0.4.0-jira.svg' }]);
  assert.deepEqual(validate('notes', r.feed), []);
});

for (const version of ['0.32.0', '0.31.1'])
  test(`the ${version} release from the v0.31.0 feed gives the five benchmark notes of 0.12 to 0.20 their SVG picture and steps, each an uploaded asset`, () => {
    const r = buildRelease({ repo: 'o/r', version, date: '2026-12-12', feed: published31, exists: existsSync });
    assert.deepEqual(validate('notes', r.feed), []);
    const drawn = r.feed.entries.filter(e => atLeast(e.version, '0.12.0') && !atLeast(e.version, '0.21.0') && e.picture);
    assert.deepEqual(drawn.map(e => e.version), ['0.18.0', '0.18.0', '0.15.0', '0.13.0', '0.12.0']);
    for (const e of drawn) {
      const file = /\/note-[\d.]+-([\w-]+\.svg)$/.exec(e.picture)?.[1];
      assert.ok(e.picture.startsWith(`https://github.com/o/r/releases/download/v${version}/note-${e.version}-`), e.picture);
      const b = bench.find(n => n.picture === file);
      assert.ok(b, `${e.title}: ${e.picture} is a benchmark picture`);
      assert.deepEqual(e.steps, b.steps, `${e.title} walks the benchmark steps`);
      const asset = r.assets.find(a => e.picture.endsWith(`/${a.name}`));
      assert.deepEqual(asset, { path: `docs/design/illustrations/${file}`, name: `note-${e.version}-${file}` });
      assert.ok(existsSync(new URL(`../${asset.path}`, import.meta.url)), asset.path);
    }
    assert.equal(r.assets.filter(a => bench.some(b => a.path === `docs/design/illustrations/${b.picture}`)).length, 5);
    assert.deepEqual(new Set(drawn.map(e => e.picture.split('/').pop().replace(/^note-[\d.]+-/, ''))), new Set(bench.map(n => n.picture)));
  });

// Every note the guide keeps from 0.12.0 on, carried or a new app note (144 and 151), carries a drawn picture and a
// walkthrough: the release uploads each picture as its own asset. A note the guide forbids is dropped, never drawn.
test('the 0.32.0 release gives every kept note from 0.12.0 on, app notes 144 and 151 included, a drawn SVG picture and steps', () => {
  const notes = [frames, whatsNew, undo], message = sha => notes.find(n => n.sha === sha).message;
  const r = buildRelease({ repo: 'o/r', version: '0.32.0', date: '2026-12-12', feed: published31, exists: existsSync,
    appPulls: appNotes(notes, '2026-12-12T18:15:38Z', message) });
  assert.deepEqual(validate('notes', r.feed), []);
  const kept = r.feed.entries.filter(e => atLeast(e.version, '0.12.0'));
  assert.ok(kept.length >= 13, `${kept.length} kept notes`);
  for (const e of kept) {
    assert.match(e.picture ?? '', /^https:\/\/github\.com\/o\/r\/releases\/download\/v0\.32\.0\/note-[\d.]+-[\w-]+\.svg$/, `${e.version} ${e.title} has a drawn picture`);
    assert.ok(e.steps?.length, `${e.version} ${e.title} has walkthrough steps`);
    const asset = r.assets.find(a => e.picture.endsWith(`/${a.name}`));
    assert.ok(asset && existsSync(new URL(`../${asset.path}`, import.meta.url)), `${e.title}: its picture ${asset?.path} is committed`);
  }
  assert.equal(new Set(kept.map(e => e.picture.replace(/.*\/note-[\d.]+-/, ''))).size, kept.length, 'each note has its own picture');
  for (const title of ['See live impact numbers', 'Use 1Password items in steps', 'Set slots per work stream'])
    assert.ok(!kept.some(e => e.title === title), `${title} is cut: a repeat, or a change only a developer feels`);
});

// The release after v0.32.1: its published feed already holds the rewritten title and sentence of each note, so a rewrite
// keyed only by the old line never applied again, and pull request 287's pictures, steps and drops did not reach the feed.
const published321 = JSON.parse(read('tests/fixtures/notes-v0.32.1.json'));
// The feed published with v0.37.4, which carries the 0.32.0 text size note from the app (pull request 149) as it was recorded.
const published374 = JSON.parse(read('tests/fixtures/notes-v0.37.4.json'));
// The feed published with v0.69.6, which carries the 0.65.0 GitHub issues note that still names the setup switch the app
// replaced with a GitHub Issues card.
const published696 = JSON.parse(read('tests/fixtures/notes-v0.69.6.json'));

test('the next release rewrites the 0.65.0 GitHub issues note for the card: title and picture kept, no switch, nothing skipped', () => {
  const r = buildRelease({ repo: 'o/r', version: '0.70.0', date: '2026-12-23', feed: published696 });
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(validate('notes', r.feed), []);
  const before = published696.entries.find(e => e.version === '0.65.0'), [e] = r.feed.entries.filter(x => x.version === '0.65.0');
  assert.equal(e.title, before.title);
  assert.equal(e.picture, before.picture);
  assert.match(e.sentence, /GitHub Issues card/);
  assert.doesNotMatch(JSON.stringify(e), /switch/i);
  assert.deepEqual(noteFaults(e.sentence), [], e.sentence);
});

test('the release after v0.32.1 applies each rewrite to a note already rewritten: its picture and steps go in, and its drop cuts it', () => {
  const r = buildRelease({ repo: 'o/r', version: '0.32.2', date: '2026-12-13', feed: published321, exists: existsSync });
  assert.deepEqual(validate('notes', r.feed), []);
  const drawn = [['0.21.0', 'Move and reorder cards'], ['0.22.0', 'Follow an update in one window'], ['0.24.0', 'See why a line waits'],
    ['0.24.0', 'Send a fault report'], ['0.25.0', 'See what usage sharing sends'], ['0.27.0', 'See when heat slows work'],
    ['0.29.0', 'Select several graph cards'], ['0.31.0', 'Add a note to a card'], ['0.32.0', 'Undo changes on the graph'], ['0.32.0', 'Frame cards on the graph']];
  for (const [version, title] of drawn) {
    const e = r.feed.entries.find(n => n.version === version && n.title === title), w = REWRITES.find(n => n.title === title);
    assert.ok(e, `${version} ${title} is in the feed`);
    const file = w.picture.split('/').pop();
    assert.equal(e.picture, `https://github.com/o/r/releases/download/v0.32.2/note-${version}-${file}`, `${title} links its uploaded picture`);
    assert.deepEqual(e.steps, w.steps, `${title} walks its steps`);
    assert.ok(r.assets.some(a => a.path === w.picture && e.picture.endsWith(`/${a.name}`)), `${title}: ${w.picture} is uploaded`);
  }
  for (const [version, title] of [['0.17.0', 'See live impact numbers'], ['0.23.0', 'Use 1Password items in steps'], ['0.24.0', 'Set slots per work stream']])
    assert.ok(!r.feed.entries.some(e => e.version === version && e.title === title), `${version} ${title} is dropped`);
  // Every note the feed keeps walks the user to its control: none is left with no picture or no steps (0.9.0's stop sign was).
  for (const e of r.feed.entries) assert.ok(e.picture && e.steps?.length, `${e.version} ${e.title} has a picture and steps`);
});

// The notes before 0.12.0 in the published v0.32.1 feed: the next release keeps only 0.9.0's stop sign (0.11.0, about What's
// new, and 0.7.0, a route, are cut), with a title, one sentence, a drawn SVG picture and steps, and no motion or still.
test('the release after v0.32.1 gives every note before 0.12.0 a title, sentence, drawn picture and steps, and no motion or still', () => {
  const r = buildRelease({ repo: 'o/r', version: '0.32.2', date: '2026-12-13', feed: published321, exists: existsSync });
  const old = r.feed.entries.filter(e => !atLeast(e.version, '0.12.0'));
  assert.deepEqual(old.map(e => [e.version, e.title]), [['0.9.0', 'Stop work at an outcome']]);
  for (const e of old) {
    assert.deepEqual(titleFaults(e.title), [], `${e.version} title "${e.title}"`);
    assert.deepEqual(noteFaults(e.sentence), [], `${e.version} sentence "${e.sentence}"`);
    assert.match(e.picture, /^https:\/\/github\.com\/o\/r\/releases\/download\/v0\.32\.2\/note-[\d.]+-[\w.-]+\.svg$/, `${e.version} has a drawn picture`);
    assert.ok(e.steps?.length, `${e.version} has walkthrough steps`);
    assert.ok(!('motion' in e) && !('still' in e), `${e.version} has no motion or still`);
  }
  for (const f of ['stop-sign.gif', 'whats-new-page.png', 'whats-new-route.gif'])
    assert.ok(!existsSync(`.github/notes/${f}`), `the old ${f} is gone`);
});

// A feature's note waits for its outcome: the code ships at merge, the announcement in the first release after the outcome is done.
const under = (number, outcome, title) => ({ number, merged_at: `2026-12-2${number % 10}T05:00:00Z`,
  body: `Kind: feature\nTitle: ${title}\nNote: ${title} now\nPicture: .github/notes/${number}.svg\nSteps: [{"target": "#x", "text": "Open it."}]${outcome ? `\nOutcome: ${outcome}` : ''}` });

test('a feature merged under an open outcome ships with no note in the release text or the feed, and is held with its picture', () => {
  const r = buildRelease({ repo: 'o/r', version: '0.66.0', date: '2026-12-22', pulls: [under(271, 'OSS-1', 'Use issues as tickets')], feed: old, states: { 'OSS-1': 'open' } });
  assert.equal(r.text, '');
  assert.deepEqual(r.feed, old);
  assert.deepEqual(r.held, [{ outcome: 'OSS-1', merged: '2026-12-21T05:00:00Z', entry: { title: 'Use issues as tickets', sentence: 'Use issues as tickets now',
    picture: 'https://github.com/o/r/releases/download/v0.66.0/note-271-271.svg' } }]);
  assert.deepEqual(r.assets, [{ path: '.github/notes/271.svg', name: 'note-271-271.svg' }], 'its picture goes up with the release that ships its code');
});

test('the first release after the outcome is done carries the held note once, with its picture, also past several releases', () => {
  let r = buildRelease({ repo: 'o/r', version: '0.66.0', date: '2026-12-22', pulls: [under(271, 'OSS-1', 'Use issues as tickets')], feed: old, states: { 'OSS-1': 'open' } });
  r = buildRelease({ repo: 'o/r', version: '0.66.1', date: '2026-12-23', feed: r.feed, held: r.held, states: { 'OSS-1': 'open' } });
  r = buildRelease({ repo: 'o/r', version: '0.67.0', date: '2026-12-24', pulls: [under(272, null, 'See runs')], feed: r.feed, held: r.held, states: { 'OSS-1': 'open' } });
  assert.deepEqual(r.feed.entries.map(e => e.title), ['See runs', ...carried.map(e => e.title)]);
  r = buildRelease({ repo: 'o/r', version: '0.67.1', date: '2026-12-25', feed: r.feed, held: r.held, states: { 'OSS-1': 'done' } });
  assert.deepEqual(r.held, []);
  assert.deepEqual(r.feed.entries[0], { version: '0.67.1', date: '2026-12-25', title: 'Use issues as tickets', sentence: 'Use issues as tickets now',
    picture: 'https://github.com/o/r/releases/download/v0.66.0/note-271-271.svg' });
  assert.match(r.text, /^## What's new in v0\.67\.1\n\n- \*\*Use issues as tickets\.\*\* /);
  assert.deepEqual(validate('notes', r.feed), []);
  r = buildRelease({ repo: 'o/r', version: '0.67.2', date: '2026-12-26', feed: r.feed, held: r.held, states: {} });
  assert.equal(r.feed.entries.filter(e => e.title === 'Use issues as tickets').length, 1, 'announced once');
});

test('a feature with no outcome is announced at merge, a cancelled outcome drops and names its note, and an unread state holds it with a warning', () => {
  const r = buildRelease({ repo: 'o/r', version: '0.66.0', date: '2026-12-22', states: { 'OSS-2': 'cancelled' },
    pulls: [under(273, null, 'Pick a lane'), under(274, 'OSS-2', 'Drop a board'), under(275, 'OSS-3', 'Read a log')] });
  assert.deepEqual(r.feed.entries.map(e => e.title), ['Pick a lane']);
  assert.deepEqual(r.dropped, [{ outcome: 'OSS-2', title: 'Drop a board' }]);
  assert.deepEqual([r.unread, r.held.map(h => h.outcome)], [['OSS-3'], ['OSS-3']]);
  assert.equal(heldWarning(r), '::warning::outcome OSS-2 was cancelled: its note "Drop a board" is dropped\n::warning::the state of outcome OSS-3 could not be read: its notes stay held');
  assert.equal(outcomeOf('Kind: feature\nOutcome: junk'), null);
});

test('outcome states are read from the tracker by id, and no key or a failed read leaves the outcome out', async () => {
  const types = { 'OSS-1': 'completed', 'OSS-2': 'canceled', 'OSS-3': 'started' }, seen = [];
  const fetch = async (url, o) => { const { variables, query } = JSON.parse(o.body); seen.push([o.headers.authorization, variables.id]); assert.match(query, /issue\(id: \$id\)/);
    if (variables.id === 'OSS-4') throw new Error('down');
    return { ok: true, json: async () => ({ data: { issue: types[variables.id] ? { state: { type: types[variables.id] } } : null } }) }; };
  assert.deepEqual(await outcomeStates(['OSS-1', 'OSS-2', 'OSS-3', 'OSS-4', 'OSS-5', 'OSS-1'], { key: 'k', fetch }), { 'OSS-1': 'done', 'OSS-2': 'cancelled', 'OSS-3': 'open' });
  assert.equal(seen.length, 5);
  assert.deepEqual(await outcomeStates(['OSS-1'], { fetch }), {});
});

test('a note that says "Steps: none, in the menu bar" is not refused and reaches the feed with no steps, and the feed passes the schema', () => {
  const body = 'Kind: feature\nTitle: Try again from menu\nNote: Try again from the menu bar when a run stops\nPicture: https://example.com/menu.svg\nSteps: none, in the menu bar';
  const r = buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', pulls: [{ number: 375, merged_at: '2026-12-11T06:30:00Z', body }] });
  const e = r.feed.entries[0];
  assert.equal(e.sentence, 'Try again from the menu bar when a run stops');
  assert.equal('steps' in e, false);
  assert.deepEqual(validate('notes', r.feed), []);
});

test('a note whose committed picture the checkout lacks warns with its pull request, and still publishes', async () => {
  const { missingWarning } = await import('../scripts/release-notes.mjs');
  const r = buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', pulls: pulls.slice(0, 1), exists: () => false });
  assert.deepEqual(r.missing, [190]);
  assert.equal(r.feed.entries.length, 1);
  assert.equal(r.feed.entries[0].picture, undefined);
  assert.match(missingWarning(r.missing), /^::warning::pull request 190 /);
  assert.deepEqual(buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', pulls: pulls.slice(0, 1) }).missing, []);
});

test('the 0.140.0 note "Run tickets in Docker containers" gets its drawing in the built feed', () => {
  const feed = { entries: [{ version: '0.140.0', date: '2026-12-26', title: 'Run tickets in Docker containers', sentence: 'Run each ticket in its own Docker container.' }] };
  const r = buildRelease({ repo: 'o/r', version: '0.141.0', date: '2026-12-27', feed, rewrites: REWRITES });
  const e = r.feed.entries.find(x => x.version === '0.140.0');
  assert.equal(e.picture, 'https://github.com/o/r/releases/download/v0.141.0/note-0.140.0-docker-cells.svg');
  assert.deepEqual(r.assets, [{ path: 'docs/design/illustrations/docker-cells.svg', name: 'note-0.140.0-docker-cells.svg' }]);
});

test('a new note with no picture is listed for the record step to refuse, and one with a picture is not', () => {
  assert.deepEqual(buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', pulls: pulls.slice(0, 1) }).unpictured, []);
  assert.deepEqual(buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', pulls: pulls.slice(0, 1), exists: () => false }).unpictured, [190]);
  assert.deepEqual(buildRelease({ repo: 'o/r', version: '0.5.0', date: '2026-12-11', pulls: [{ number: 194, merged_at: '2026-12-11T08:00:00Z', body: 'Kind: feature\nTitle: Pick a theme\nNote: Pick a theme' }] }).unpictured, [194]);
});

test('the carried receiver note is dropped from the feed, so no card has no picture', () => {
  const e = { version: '0.149.0', date: '2026-12-26', title: 'Run local jobs through the receiver', sentence: 'Jobs in your local slots can now run in the job receiver on the same Mac, set in the settings file.' };
  assert.equal(rewritten(e, REWRITES), null);
});

test('a Linear key refused for every outcome exits non-zero after the files are written, and no key is a skipped read that stays green', async () => {
  const { mkdtempSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const { writeRelease } = await import('../scripts/release-notes.mjs');
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), 'rn-'));
  const body = 'Kind: feature\nTitle: Drop a board\nNote: Drop a board from its menu\nPicture: https://example.com/a.svg\nOutcome: ZED-1';
  const input = { repo: 'o/r', version: '1.0.0', pulls: [{ number: 5, merged_at: '2026-12-11T05:00:00Z', body }], appPulls: [], feed: null, held: [] };
  const fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
  const quiet = console.error; console.error = () => {};
  process.chdir(dir);
  try {
    assert.equal(await writeRelease(input, { key: 'bad', fetch }), 1);
    assert.ok(existsSync('notes.json') && existsSync('held.json') && existsSync('release-notes.md'));
    assert.equal(await writeRelease(input, { fetch }), 0);
    assert.ok(JSON.parse(readFileSync('held.json', 'utf8')).held.length === 1, 'the note stays held');
    assert.equal(await writeRelease({ ...input, pulls: [] }, { fetch }), 0);
  } finally { process.chdir(here); console.error = quiet; }
});

test('a release packs the svg of every entry, and a picture that cannot be read stops it naming the note', async () => {
  const { packedPictures, pictureAt } = await import('../scripts/release-notes.mjs');
  const link = (tag, n) => `https://github.com/o/r/releases/download/${tag}/${n}`;
  const entries = [
    { version: '0.5.0', date: '2026-12-11', title: 'Export a board', sentence: 's', picture: link('v0.5.0', 'note-190-export.svg') },
    { version: '0.4.0', date: '2026-12-09', title: 'Use older power', sentence: 't', picture: link('v0.4.0', 'old.svg') }];
  const assets = [{ path: '.github/notes/export.svg', name: 'note-190-export.svg' }];
  const asked = [];
  const got = packedPictures(entries, { repo: 'o/r', version: '0.5.0', assets, readLocal: p => `<svg data-from="${p}"/>`, readLink: (t, n) => (asked.push(`${t}/${n}`), '<svg id="old"/>') });
  assert.deepEqual(got.map(p => `${p.tag}/${p.name}`), ['v0.5.0/note-190-export.svg', 'v0.4.0/old.svg']);
  assert.deepEqual(asked, ['v0.4.0/old.svg'], 'this release\'s own picture comes from the checkout, a carried one from its link');
  const fail = readLink => () => packedPictures(entries, { repo: 'o/r', version: '0.5.0', assets, readLocal: () => '<svg/>', readLink });
  assert.throws(fail(() => { throw new Error('HTTP 404'); }), /Use older power.*v0\.4\.0.*old\.svg.*HTTP 404/);
  assert.throws(fail(() => '<html/>'), /Use older power.*is no svg/);
  assert.throws(() => packedPictures([{ ...entries[0], picture: undefined }], { repo: 'o/r', version: '0.5.0', readLink: () => '' }), /Export a board.*no picture/);
  assert.equal(pictureAt('https://example.com/a.svg', 'o/r'), null);
});
