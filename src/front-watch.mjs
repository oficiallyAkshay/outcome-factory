// Keeps the front process up. When it dies, the engine starts it again within 2 seconds. When it dies 3 times in a minute, the engine
// stops starting it, answers on the port itself (the old way) and raises one alarm that says why.
import { sleep } from './time.mjs';

const LIMIT = 3, WINDOW_MS = 60_000, AGAIN_MS = 500;

export function watchFront({ start, ownPort, alarm, now = Date.now, wait = sleep, stopped = () => false }) {
  const deaths = [];
  let given = false;
  const state = { front: null, gaveUp: () => given };
  const watch = front => {
    state.front = front;
    front.child.once('exit', async () => {
      if (stopped()) return;
      const t = now();
      deaths.push(t);
      while (deaths.length && t - deaths[0] > WINDOW_MS) deaths.shift();
      if (deaths.length >= LIMIT) {
        given = true; state.front = null;
        alarm({ key: 'engine:front-dies', text: `the front process died ${deaths.length} times in a minute, so the engine answers on the port itself until it is restarted` });
        try { await ownPort(); } catch (e) { alarm({ key: 'engine:front-dies', text: `the front process died ${deaths.length} times in a minute and the engine could not take the port: ${e.message}` }); }
        return;
      }
      await wait(AGAIN_MS);
      if (stopped()) return;
      try { const next = await start(); if (next) watch(next); else { given = true; await ownPort(); } } catch { state.front = null; given = true; await ownPort().catch(() => {}); }
    });
  };
  return { watch, state };
}
