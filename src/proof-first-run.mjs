// A saved proof with a command runs it once and shows what it read: its number, or its error. A command with no data yet, or one that is
// not built yet, is a warning and never refuses the save. Only a command read on the engine Mac runs here (the save is on that Mac).
import { readByCode, defaultContext } from './proof-code-read.mjs';
import { ENGINE_MACHINE } from './proof-typed.mjs';

// The causes that mean "not ready yet", not "this command cannot work".
const NOT_READY = new Set(['source-pending', 'script-missing', 'option-unreleased']);

export async function firstRun(proof, { read = readByCode, ctx = defaultContext({ machine: ENGINE_MACHINE }) } = {}) {
  if (proof?.source?.type !== 'command') return null;
  if (proof.readOn !== ENGINE_MACHINE) return { ran: false, warning: `the command is read on ${proof.readOn}, so it was not run here` };
  const c = await read({ ...proof, wake: false }, ctx);
  if (c.unread !== true) return { ran: true, value: c.value };
  const reason = String(c.reason ?? 'the command could not be read');
  return NOT_READY.has(c.code) ? { ran: true, warning: reason, ...(c.code ? { code: c.code } : {}) } : { ran: true, error: reason, ...(c.code ? { code: c.code } : {}) };
}
