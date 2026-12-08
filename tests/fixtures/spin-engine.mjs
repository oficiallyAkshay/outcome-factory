// A job engine whose one code step spins: its heartbeat timer never runs again.
export default () => ({ runbooks: { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'spin' }] } }, code: { spin: () => { for (;;); } } });
