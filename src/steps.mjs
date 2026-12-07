// The built-in code steps and wait checks that runbooks name. A config may add its own module of steps.
import { exec } from '../adapters/exec.mjs';
import { raise } from './questions.mjs';

export function builtins(adapters) {
  const code = {
    'shell': async ({ step, ticket }) => (await exec('sh', ['-c', step.command ?? 'true'], { env: { OF_TICKET: ticket.id } })).trim(),
    'question.ask': ({ db, ticket, step }) => raise(db, ticket.id, { text: step.text ?? `Is ${ticket.id} ready to go on?`, choices: step.choices, suggestion: step.suggestion }, adapters),
    'tracker.comment': async ({ ticket, outputs }) => adapters.tracker?.comment?.(ticket.id, `Outcome Factory: ${JSON.stringify(outputs).slice(0, 1000)}`),
    'github.pr.open': async ({ ticket, outputs }) => adapters.github.openPr({ branch: outputs.branch ?? `of/${ticket.id}`, title: ticket.title ?? ticket.id, body: `Built by Outcome Factory for ${ticket.id}.` }),
    'github.pr.arm': async ({ outputs }) => adapters.github.armMerge(prNumber(outputs)),
  };
  const waits = {
    'question.answered': ({ db, ticket }) => {
      const q = db.entries(ticket.id, 'question').at(-1);
      return !q || db.entries(ticket.id, 'answer').some(a => a.round === q.round);
    },
    'github.pr.merged': async ({ outputs }) => adapters.github.merged(prNumber(outputs)),
  };
  return { code, waits };
}

function prNumber(outputs) {
  for (const v of Object.values(outputs)) {
    const m = typeof v === 'string' && v.match(/\/pull\/(\d+)/);
    if (m) return Number(m[1]);
  }
  throw new Error('no pull request in earlier outputs');
}
