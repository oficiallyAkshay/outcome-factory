// A job engine whose one code step waits for ever but keeps the loop alive (a long agent step).
export default () => ({ runbooks: { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'hang' }] } },
  code: { hang: () => new Promise(() => { setInterval(() => {}, 1000); }) } });
