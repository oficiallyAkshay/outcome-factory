// The Spillproof check of an agent session's `gh` (adapters/agent/out-guard.mjs, cell/receiver/outgoing.mjs): a repository goes public
// only after Spillproof audited its exact commit (src/spillproof.mjs), and it is read once more just after the switch. A sure find then
// makes it private again and tells the owner. On unless the config turned it off.
import { join } from 'node:path';
import { publicSwitch, audit as spillAudit } from '../../src/spillproof.mjs';
import { askEngine } from './write-turn.mjs';

// The Spillproof setting of the config, as the variables the check reads. On is the default: only `enabled: false` writes OF_SPILLPROOF=off.
export const spillVars = c => (c?.enabled === false ? { OF_SPILLPROOF: 'off' } : { ...(c?.command && { OF_SPILLPROOF_CMD: c.command }), ...(c?.privateList && { OF_SPILLPROOF_LIST: c.privateList }) });

// The gate of the guard: before(tool, args) gives the line that stops the command, or null. after(tool, args, { run, say }) is called
// when the command passed; run(args) runs the same program once more.
export function publicGate(env = process.env, { audit = spillAudit, cwd = process.cwd(), fetch = globalThis.fetch } = {}) {
  const switchOf = (tool, args) => (env.OF_SPILLPROOF === 'off' ? null : publicSwitch(tool, args));
  const spill = sw => ({ dir: sw.source ? join(cwd, sw.source) : cwd, command: env.OF_SPILLPROOF_CMD || 'spillproof', privateList: env.OF_SPILLPROOF_LIST || null });
  return {
    async before(tool, args) {
      const sw = switchOf(tool, args);
      if (!sw) return null;
      if (sw.create && !sw.source) return 'Spillproof has no commit to audit for a new public repository: make it private, push the commit, then make it public.';
      const a = await audit({ ...spill(sw), slug: sw.create ? null : sw.slug });
      return a.ok ? null : a.line;
    },
    async after(tool, args, { run, say }) {
      const sw = switchOf(tool, args);
      if (!sw) return;
      const slug = sw.slug ?? args.find(a => /^[\w.-]+\/[\w.-]+$/.test(a));
      const b = await audit({ ...spill(sw), again: true, ...(slug && { slug }) });
      if (!b.found || !slug) return;
      await run(['repo', 'edit', slug, '--visibility', 'private', '--accept-visibility-change-consequences']);
      say(`${b.line} ${slug} was made private again, and the owner is asked.`);
      try { await askEngine('/api/spillproof/found', { slug, line: b.line }, { env, fetch }); } catch { /* the line above stands */ }
    },
  };
}
