// The test reply agent (docs/reference/test-engine.md): a chat reply agent with no model, for the chat case runs. It reads the newest
// owner line of the prompt and acts on the order in it: `[test:answer]`, `[test:slow]`, `[test:halfway]`, `[test:fail]` or `[test:silent]`.
// A message with no order gets the answer. It proposes no action, so a chat it serves changes nothing.
export const ORDERS = ['answer', 'slow', 'halfway', 'fail', 'silent'];
export const ANSWER = 'This is the test reply agent. It answered.';
const ORDER = /\[test:(\w+)\]/;
const wait = (ms, signal) => new Promise((ok, no) => {
  const t = setTimeout(ok, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); no(new Error('aborted')); }, { once: true });
});

// The order in the newest owner line of the chat the prompt holds.
export function orderOf(prompt) {
  const owner = String(prompt ?? '').split('\n').filter(l => l.startsWith('Owner: '));
  const m = ORDER.exec(owner.at(-1) ?? '');
  return m && ORDERS.includes(m[1]) ? m[1] : 'answer';
}

export function testReplyAgent({ stepMs = 40, steps = 6 } = {}) {
  return {
    async *stream(prompt, { signal } = {}) {
      const order = orderOf(prompt);
      if (order === 'silent') return;
      if (order === 'fail') throw new Error('the test agent failed on order');
      if (order === 'answer') { yield `${ANSWER}\n`; return; }
      for (let i = 1; i <= steps; i++) {
        if (order === 'halfway' && i > steps / 2) throw new Error('the test agent stopped halfway');
        await wait(stepMs, signal);
        yield `Part ${i} of the slow test reply.\n`;
      }
    },
  };
}
