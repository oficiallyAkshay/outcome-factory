// One look at a waiting pull request asks GitHub for the same answer in several places: the pull request, its checks, their runs. Inside
// `oneLook` each is asked once and that answer serves the whole look. The next look starts with none, and a write ends what is kept.
// Outside a look every call reads. A read that fails is not kept. A leaf, so an adapter may import it.
import { AsyncLocalStorage } from 'node:async_hooks';

const looks = new AsyncLocalStorage();
export const oneLook = fn => looks.run(new Map(), fn);
export const keepLook = (key, value) => { looks.getStore()?.set(key, Promise.resolve(value)); };
export const forgetLook = () => looks.getStore()?.clear();
export function onceALook(key, read) {
  const look = looks.getStore();
  if (!look) return read();
  if (!look.has(key)) {
    const asked = read();
    look.set(key, asked);
    asked.catch(() => look.delete(key));
  }
  return look.get(key);
}
