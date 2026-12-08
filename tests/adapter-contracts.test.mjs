import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertAdapter, assertAdapters, CONTRACTS } from '../adapters/contracts.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { github } from '../adapters/github.mjs';
import { chat } from '../adapters/chat.mjs';
import { buildEngine } from '../src/engine.mjs';

test('an adapter that lacks a required member fails at boot, naming the member', () => {
  const agent = { run() {}, dir() {}, reply() {}, complete() {} };
  assert.throws(() => assertAdapter('agent', agent), /agent lacks: finish, interpret/);
  assert.throws(() => assertAdapters({ agent, tracker: null }), /agent lacks: finish, interpret/);
});

test('the built-in adapters meet their contracts, and a null tracker is skipped', () => {
  assert.doesNotThrow(() => assertAdapters({ tracker: null, agent: cliAgent({}), github: github({}), chat: chat({}) }));
  assert.deepEqual(Object.keys(CONTRACTS).sort(), ['agent', 'chat', 'github', 'tracker']);
});

test('buildEngine builds with the built-in adapters', async () => {
  const e = await buildEngine({ adapters: {}, db: '/nonexistent/x.db', runbooks: {} });
  assert.ok(e.adapters.agent.interpret);
});

// The contract is the engine's own call list: every member the engine calls on an adapter is in the contract, and
// a member called with no guard is required, so a conforming adapter cannot fail in the middle of a run.
test('every adapter member the engine calls is in its contract, and an unguarded call is required', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const doors = {
    github: String.raw`(?:\bhub(?:\([^)]*\))?|adapters\.github\)|adapters\.github)`,
    tracker: String.raw`(?:adapters\??\.tracker|\btracker)`,
    agent: String.raw`(?:adapters\??\.agent|\bagent)`,
    chat: String.raw`(?:adapters\??\.chat|\bchat)`,
  };
  const noGuard = { github: ['ciUsage'], tracker: ['toTicket', 'push', 'tick', 'webhook'] }; // push, tick and webhook and ciUsage sit behind an if on the member; fromLinear maps a Linear webhook with the Linear adapter by default
  const seen = [];
  for (const f of readdirSync(new URL('../src/', import.meta.url)).filter(f => f.endsWith('.mjs'))) {
    const text = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    for (const [door, recv] of Object.entries(doors)) {
      for (const m of text.matchAll(new RegExp(`${recv}(\\?)?\\.(\\w+)(\\?\\.)?\\(`, 'g'))) {
        if (door === 'chat' && m[2] === 'join') continue; // planner.mjs: a local list called chat
        seen.push({ door, member: m[2], guarded: !!(m[1] || m[3]), file: f });
      }
    }
  }
  assert.ok(seen.some(s => s.door === 'github' && s.member === 'rerunFailed'), 'the scan finds the github calls');
  for (const { door, member, guarded, file } of seen) {
    const c = CONTRACTS[door];
    assert.ok(c.required.includes(member) || c.optional.includes(member), `${file} calls ${door}.${member}: add it to the contract`);
    if (!guarded && !(noGuard[door] ?? []).includes(member)) assert.ok(c.required.includes(member), `${file} calls ${door}.${member} with no guard: it must be required`);
  }
});

test('the github adapter meets its full contract, and a tracker with no name fails at boot', () => {
  const gh = github({});
  for (const m of [...CONTRACTS.github.required, 'ciUsage', 'disarmMerge', 'updateBranch', 'deleteBranch', 'recentMerges']) assert.equal(typeof gh[m], 'function', m);
  assert.throws(() => assertAdapter('tracker', { pull() {}, comment() {}, create() {} }), /tracker lacks: name/);
  assert.doesNotThrow(() => assertAdapter('tracker', { name: 'x', pull() {}, comment() {}, create() {} }));
});
