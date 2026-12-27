// Workflows are the formulas: they compose runbooks, call other workflows, and file tickets.
// A workflow names runbooks or other workflows in order, declares parameters with defaults,
// and may declare `files`: tickets it creates in the tracker, with blockers between them.
// The engine ships no runbooks; the install's config repository fills the named slots.
import { existsSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { fileChild } from './child.mjs';
import { knownNeed } from './needs.mjs';
import { KINDS } from './job-kinds.mjs';
// An index file the engine ships (template/index) is read from there when the board has none of its own (src/instructions.mjs).
const shipsIndex = f => basename(dirname(f)) === 'index' && existsSync(fileURLToPath(new URL(`../template/index/${basename(f)}`, import.meta.url)));

const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*\}\}/g;
const keyOf = (f, i) => f.key ?? String(i + 1);

function edges({ runbooks = {}, workflows = {} }) {
  const g = new Map();
  const add = (from, to) => { if (!g.has(from)) g.set(from, new Set()); g.get(from).add(to); };
  for (const rb of Object.values(runbooks)) { add(rb.id, null); for (const s of rb.steps ?? []) if (s.kind === 'workflow' && s.workflow) add(rb.id, s.workflow); }
  for (const wf of Object.values(workflows)) { add(wf.id, null); for (const r of wf.runbooks ?? []) add(wf.id, r); }
  for (const set of g.values()) set.delete(null);
  return g;
}

export function workflowCycles(world) {
  const g = edges(world);
  const state = new Map();
  const stack = [];
  const seen = new Set();
  const cycles = [];
  const visit = n => {
    state.set(n, 'open');
    stack.push(n);
    for (const m of [...(g.get(n) ?? [])].sort()) {
      if (state.get(m) === 'open') {
        const path = [...stack.slice(stack.indexOf(m)), m];
        const key = [...new Set(path)].sort().join(' ');
        if (!seen.has(key)) { seen.add(key); cycles.push(path); }
      } else if (!state.has(m)) visit(m);
    }
    stack.pop();
    state.set(n, 'closed');
  };
  for (const n of [...g.keys()].sort()) if (!state.has(n)) visit(n);
  return cycles;
}

function reachable(g, from) {
  const out = new Set([from]);
  const todo = [from];
  while (todo.length) for (const m of g.get(todo.pop()) ?? []) if (!out.has(m)) { out.add(m); todo.push(m); }
  return out;
}

function fill(text, params, where) {
  return (text ?? '').replace(PLACEHOLDER, (_, k) => {
    if (!(k in params)) throw new Error(`${where}: unknown parameter: ${k}`);
    return String(params[k]);
  });
}

function resolveParams(wf, given, { strict }) {
  const decl = wf.params ?? {};
  if (strict) for (const k of Object.keys(given)) if (!(k in decl)) throw new Error(`${wf.id}: unknown parameter: ${k}`);
  const out = {};
  for (const [k, d] of Object.entries(decl)) {
    const v = given[k] ?? d?.default;
    if (v === undefined) throw new Error(`${wf.id}: missing parameter: ${k}`);
    out[k] = v;
  }
  return out;
}

export function planWorkflow(id, { runbooks = {}, workflows = {}, params = {}, strict = true } = {}) {
  const g = edges({ runbooks, workflows });
  const near = reachable(g, id);
  const cycle = workflowCycles({ runbooks, workflows }).find(c => c.some(n => near.has(n)));
  if (cycle) throw new Error(`cycle: ${cycle.join(' -> ')}`);
  const walk = (wid, given, isTop) => {
    const wf = workflows[wid];
    if (!wf) throw new Error(`no workflow: ${wid}`);
    const p = resolveParams(wf, given, { strict: isTop && strict });
    const files = (wf.files ?? []).map((f, i) => ({
      key: keyOf(f, i), title: fill(f.title, p, `${wid} file ${keyOf(f, i)}`), text: fill(f.text, p, `${wid} file ${keyOf(f, i)}`),
      blockedBy: f.blockedBy ?? [], runbook: f.runbook ?? null,
    }));
    const steps = (wf.runbooks ?? []).map(name => {
      if (workflows[name]) return { kind: 'workflow', name, ...walk(name, p, false) };
      if (runbooks[name]) return { kind: 'runbook', name, steps: runbooks[name].steps.map(s => ({ id: s.id, kind: s.kind })) };
      throw new Error(`${wid}: no runbook or workflow: ${name}`);
    });
    return { id: wid, params: p, files, steps };
  };
  return walk(id, params, true);
}

export function formatPlan(plan, depth = 0) {
  const pad = '  '.repeat(depth);
  const ps = Object.entries(plan.params).map(([k, v]) => `${k}=${v}`).join(', ');
  const lines = [`${pad}workflow ${plan.id}${ps ? ` (${ps})` : ''}`];
  for (const f of plan.files) {
    const extra = [f.blockedBy.length ? `blocked by ${f.blockedBy.join(', ')}` : '', f.runbook ? `runs ${f.runbook}` : ''].filter(Boolean).join('; ');
    lines.push(`${pad}  file "${f.title}"${extra ? ` ${extra}` : ''}`);
  }
  for (const s of plan.steps) {
    if (s.kind === 'workflow') lines.push(formatPlan(s, depth + 1));
    else lines.push(`${pad}  runbook ${s.name} (${s.steps.map(x => `${x.kind}:${x.id}`).join(', ')})`);
  }
  return lines.join('\n');
}

function fileOrder(files) {
  const byKey = new Map();
  for (const f of files) {
    if (byKey.has(f.key)) throw new Error(`duplicate file key: ${f.key}`);
    byKey.set(f.key, f);
  }
  for (const f of files) for (const b of f.blockedBy ?? []) if (!byKey.has(b)) throw new Error(`file ${f.key}: unknown blocker: ${b}`);
  const done = new Set();
  const order = [];
  while (order.length < files.length) {
    const next = files.find(f => !done.has(f.key) && (f.blockedBy ?? []).every(b => done.has(b)));
    if (!next) throw new Error(`blocker loop among: ${files.filter(f => !done.has(f.key)).map(f => f.key).join(', ')}`);
    done.add(next.key);
    order.push(next);
  }
  return order;
}

export async function fileTickets(plan, { parent = null, db, adapters = {} }) {
  const files = plan.files.map((f, i) => ({ ...f, key: keyOf(f, i) }));
  const order = fileOrder(files);
  const ids = {};
  if (!order.length) return ids;
  if (typeof adapters.tracker?.create !== 'function') throw new Error('no tracker with a create call');
  for (const f of order) ids[f.key] = await fileChild(db, adapters, parent, { title: f.title, body: f.text ?? null, blockers: (f.blockedBy ?? []).map(b => ids[b]), job: f.runbook ?? null, key: `file:${parent ?? ''}:${f.key}` });
  return ids;
}

export function workflowSteps(adapters, cfg) {
  return {
    'workflow.file': async ({ step, ticket, db }) => {
      const plan = planWorkflow(step.with?.workflow ?? step.workflow, { runbooks: cfg.runbooks, workflows: cfg.workflows, params: ticket.params ?? {}, strict: false });
      return fileTickets(plan, { parent: ticket.id, db, adapters });
    },
  };
}

// Code steps and wait checks from the config's own module: `"code": "./steps.mjs"`.
export async function loadCodeSteps(cfg, adapters = {}) {
  const rel = cfg.code;
  if (!rel) return { code: {}, waits: {} };
  const file = resolve(cfg.base, rel);
  if (!existsSync(file)) throw new Error(`no code module: ${rel}`);
  const mod = await import(pathToFileURL(file).href);
  const got = typeof mod.default === 'function' ? await mod.default(adapters) : mod;
  return { code: { ...(got.code ?? {}) }, waits: { ...(got.waits ?? {}) } };
}

export function checkConfig(cfg, { code = {}, waits = {} } = {}) {
  const { runbooks = {}, workflows = {} } = cfg;
  const problems = [];
  const known = n => n in runbooks || n in workflows;
  for (const rb of Object.values(runbooks)) for (const s of rb.steps ?? []) {
    const at = `${rb.id}/${s.id}`;
    if ((rb.steps ?? []).filter(x => x.id === s.id).length > 1) problems.push(`${at}: duplicate step id`);
    for (const k of ['onFail', 'onConflict']) if (s[k] != null && !(rb.steps ?? []).some(x => x.id === s[k])) problems.push(`${at}: ${k} names no step in this runbook: ${s[k]}`);
    for (const n of s.needs ?? []) if (!knownNeed(n)) problems.push(`${at}: needs "${n}", which is not on the list of needs`);
    if (s.kind === 'code' && !(s.run in code) && s.run !== 'workflow.file') problems.push(`${at}: no code step: ${s.run}`);
    if (s.kind === 'wait' && !(s.until in waits)) problems.push(`${at}: no wait check: ${s.until}`);
    if (s.kind === 'workflow' && !known(s.workflow)) problems.push(`${at}: no runbook or workflow: ${s.workflow}`);
    if (Array.isArray(s.secrets)) for (const x of s.secrets) if (x && typeof x.vault === 'string' && !(cfg.adapters?.agent?.secretVaults ?? []).includes(x.vault)) problems.push(`${at}: names a 1Password item in vault "${x.vault}", which is not in secretVaults`);
    if (s.kind === 'agent' && cfg.base && s.index && !existsSync(resolve(cfg.base, s.index)) && !shipsIndex(resolve(cfg.base, s.index))) problems.push(`${at}: no index file: ${s.index}`);
  }
  for (const [kind, k] of Object.entries(KINDS)) for (const n of k.needs ?? []) if (!knownNeed(n)) problems.push(`job kind ${kind}: needs "${n}", which is not on the list of needs`);
  for (const wf of Object.values(workflows)) {
    for (const r of wf.runbooks ?? []) if (!known(r)) problems.push(`${wf.id}: no runbook or workflow: ${r}`);
    const files = (wf.files ?? []).map((f, i) => ({ ...f, key: keyOf(f, i) }));
    const keys = new Set(files.map(f => f.key));
    const params = Object.keys(wf.params ?? {});
    for (const f of files) {
      for (const b of f.blockedBy ?? []) if (!keys.has(b)) problems.push(`${wf.id}: file ${f.key}: unknown blocker: ${b}`);
      if (f.runbook && !known(f.runbook)) problems.push(`${wf.id}: file ${f.key}: no runbook: ${f.runbook}`);
      for (const [, p] of `${f.title ?? ''} ${f.text ?? ''}`.matchAll(PLACEHOLDER)) if (!params.includes(p)) problems.push(`${wf.id}: file ${f.key}: unknown parameter: ${p}`);
    }
    if (files.every(f => (f.blockedBy ?? []).every(b => keys.has(b)))) {
      try { fileOrder(files); } catch (e) { problems.push(`${wf.id}: ${e.message}`); }
    }
  }
  for (const c of workflowCycles(cfg)) problems.push(`cycle: ${c.join(' -> ')}`);
  return problems;
}
