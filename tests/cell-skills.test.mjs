// The skills a Linux cell clones at its start (cell/receiver/skills.mjs): a local repository stands for the skills repository, and git is the real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { installSkills, skillsResult, skillsHealth } from '../cell/receiver/skills.mjs';
import { sheet } from '../cell/receiver/sheet.mjs';
import { createService } from '../cell/receiver/index.mjs';

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', `user.email=${['t', 'example.invalid'].join('\u0040')}`, ...args], { encoding: 'utf8' }).trim();
function world(t) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-skills-'));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const remote = path.join(base, 'remote');
	fs.mkdirSync(path.join(remote, 'craft', 'lettering'), { recursive: true });
	fs.writeFileSync(path.join(remote, 'craft', 'lettering', 'SKILL.md'), '# lettering\n');
	execFileSync('git', ['init', '-q', '-b', 'main', remote]);
	git(remote, 'add', '.'); git(remote, 'commit', '-q', '-m', 'first');
	return { base, remote, commit: git(remote, 'rev-parse', 'HEAD'), root: path.join(base, 'skills'), skillsDir: path.join(base, 'home', '.claude', 'skills') };
}
const env = { PATH: process.env.PATH, HOME: os.tmpdir() };

test('a cell started with the setting has the listed skills in the skills folder of the job\'s Claude, and names the commit', async t => {
	const w = world(t);
	const r = await installSkills({ root: w.root, skillsDir: w.skillsDir, repos: '["example/skillset"]', skills: '["skillset:craft/lettering"]', env, urlFor: () => w.remote });
	assert.deepEqual(r, { commits: { skillset: w.commit }, linked: ['lettering'] });
	assert.equal(fs.readFileSync(path.join(w.skillsDir, 'lettering', 'SKILL.md'), 'utf8'), '# lettering\n');
	assert.equal(fs.readlinkSync(path.join(w.skillsDir, 'lettering')), path.join(w.root, 'skillset', 'craft', 'lettering'));
	assert.deepEqual(skillsHealth(r), { commits: { skillset: w.commit }, linked: ['lettering'] });
});

test('a clone that fails, a skill that is not there and a setting that names none each give a reason and link nothing', async t => {
	const w = world(t);
	const base = { root: w.root, skillsDir: w.skillsDir, env, urlFor: () => path.join(w.base, 'nowhere') };
	const bad = await installSkills({ ...base, repos: '["example/skillset"]', skills: '["skillset:craft/lettering"]' });
	assert.match(bad.failed[0], /skillset could not be cloned/);
	assert.equal(fs.existsSync(w.skillsDir), false);
	const gone = await installSkills({ ...base, urlFor: () => w.remote, repos: '["example/skillset"]', skills: '["skillset:craft/missing", "skillset:../outside"]' });
	assert.equal(gone.failed.length, 2);
	assert.match((await installSkills({ ...base, repos: '', skills: '' })).failed[0], /no skills are set/);
	assert.match((await installSkills({ ...base, repos: 'x', skills: '[]' })).failed[0], /not a JSON list/);
	assert.match((await skillsResult({ repos: '' })).failed[0], /no skills are set/);
	assert.match((await skillsResult({ repos: '["a/b"]', root: w.root, waitMs: 20, pollMs: 5 })).failed[0], /no answer/);
});

test('the sheet of a Linux cell lacks skills when they failed, and nothing when they are there; /health shows them and stays 200', async t => {
	const config = { service: { repos: {} } };
	const failed = await sheet({ config, env: {}, platform: 'linux', skills: { failed: ['the skills repository skillset could not be cloned (exit 128)'] } });
	assert.match(failed.lacks.skills, /could not be cloned/);
	assert.deepEqual((await sheet({ config, env: {}, platform: 'linux', skills: { commits: { s: 'a'.repeat(40) }, linked: ['lettering'] } })).lacks, {});
	assert.equal('lacks' in await sheet({ config, env: {}, platform: 'linux' }), false);
	const w = world(t);
	const service = createService({ config: { stateDir: path.join(w.base, 'state'), scratch: w.base, slots: 1 }, token: 't', skills: skillsHealth({ failed: ['x'] }) });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	t.after(() => service.close());
	const res = await fetch(`http://127.0.0.1:${service.server.address().port}/health`);
	assert.equal(res.status, 200);
	assert.deepEqual((await res.json()).skills, { failed: ['x'] });
});
