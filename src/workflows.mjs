// Workflows are the formulas: they compose runbooks, call other workflows, and file tickets.
// A workflow names runbooks or other workflows in order, declares parameters with defaults,
// and may declare `files`: tickets it creates in the tracker, with blockers between them.
// The engine ships no runbooks; the install's config repository fills the named slots.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { screenChildren, fileChild } from './child.mjs';

const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*\}\}/g;
const keyOf = (f, i) => f.key ?? String(i + 1);

// The edges between runbooks and workflows: a workflow to each name it lists, a runbook to each workflow step.
function edges({ runbooks = {}, workflows = {} }) {
  const g = new Map();
  const add = (from, to) => { if (!g.has(from)) g.set(from, new Set()); g.get(from).add(to); };
  for (const rb of Object.values(runbooks)) { add(rb.id, null); for (const s of rb.steps ?? []) if (s.kind === 'workflow' && s.workflow) add(rb.id, s.workflow); }
  for (const wf of Object.values(workflows)) { add(wf.id, null); for (const r of wf.runbooks ?? []) add(wf.id, r); }
  for (const set of g.values()) set.delete(null);
  return g;
}

// Every cycle, each once, as a path that starts and ends on the same name.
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

// The plan of a workflow: its parameters, the tree of runbooks and workflows it runs, and the tickets it files.
// Nothing runs and nothing is filed: this is the dry run.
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

// Order files so each blocker comes before the tickets it blocks; keep the given order otherwise.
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

// File a plan's tickets through the tracker's create call. Returns { key: ticket id }.
// With `db` (the running ticket's database) each ticket goes through the shared child filing: the outbound screen,
// the local fallback when the tracker has no create call, one upsert, and a record on the parent.
export async function fileTickets(plan, tracker, { parent = null, db = null, adapters = {} } = {}) {
  const files = plan.files.map((f, i) => ({ ...f, key: keyOf(f, i) }));
  const order = fileOrder(files);
  if (!order.length) return {};
  if (!db && typeof tracker?.create !== 'function') throw new Error('no tracker with a create call');
  const ids = {};
  if (db) {
    screenChildren(db, adapters, parent, order.map(f => ({ title: f.title, body: f.text ?? null })));
    for (const f of order) ids[f.key] = await fileChild(db, { ...adapters, tracker }, parent, { title: f.title, body: f.text ?? null, blockers: (f.blockedBy ?? []).map(b => ids[b]), job: f.runbook ?? null, key: `file:${parent ?? ''}:${f.key}` });
    return ids;
  }
  for (const f of order) {
    const { id } = await tracker.create({ title: f.title, body: f.text ?? null, parent, blockers: (f.blockedBy ?? []).map(b => ids[b]), job: f.runbook ?? null, key: `file:${parent ?? ''}:${f.key}` });
    ids[f.key] = id;
  }
  return ids;
}

// The code step a workflow with files runs first: it files the workflow's tickets under the running ticket.
// The step is durable, so a finished filing never runs again.
export function workflowSteps(adapters, cfg) {
  return {
    'workflow.file': async ({ step, ticket, db }) => {
      const plan = planWorkflow(step.with?.workflow ?? step.workflow, { runbooks: cfg.runbooks, workflows: cfg.workflows, params: ticket.params ?? {}, strict: false });
      return fileTickets(plan, adapters.tracker, { parent: ticket.id, db, adapters });
    },
  };
}

// Code steps and wait checks from the config's own module: `"code": "./steps.mjs"`.
// The module exports `code` and `waits`, or a default function (adapters) => ({ code, waits }).
export async function loadCodeSteps(cfg, adapters = {}) {
  const rel = cfg.code;
  if (!rel) return { code: {}, waits: {} };
  const file = resolve(cfg.base, rel);
  if (!existsSync(file)) throw new Error(`no code module: ${rel}`);
  const mod = await import(pathToFileURL(file).href);
  const got = typeof mod.default === 'function' ? await mod.default(adapters) : mod;
  return { code: { ...(got.code ?? {}) }, waits: { ...(got.waits ?? {}) } };
}

// Check every runbook slot and workflow: named code steps, wait checks, runbooks, index files,
// file blockers and parameters, and cycles. Returns a list of problems; empty means all is well.
export function checkConfig(cfg, { code = {}, waits = {} } = {}) {
  const { runbooks = {}, workflows = {} } = cfg;
  const problems = [];
  const known = n => n in runbooks || n in workflows;
  for (const rb of Object.values(runbooks)) for (const s of rb.steps ?? []) {
    const at = `${rb.id}/${s.id}`;
    if ((rb.steps ?? []).filter(x => x.id === s.id).length > 1) problems.push(`${at}: duplicate step id`);
    for (const k of ['onFail', 'onConflict']) if (s[k] != null && !(rb.steps ?? []).some(x => x.id === s[k])) problems.push(`${at}: ${k} names no step in this runbook: ${s[k]}`);
    if (s.kind === 'code' && !(s.run in code) && s.run !== 'workflow.file') problems.push(`${at}: no code step: ${s.run}`);
    if (s.kind === 'wait' && !(s.until in waits)) problems.push(`${at}: no wait check: ${s.until}`);
    if (s.kind === 'workflow' && !known(s.workflow)) problems.push(`${at}: no runbook or workflow: ${s.workflow}`);
    if (s.kind === 'agent' && cfg.base && s.index && !existsSync(resolve(cfg.base, s.index))) problems.push(`${at}: no index file: ${s.index}`);
  }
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
