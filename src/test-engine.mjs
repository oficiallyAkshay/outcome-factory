// `outcome-factory test-engine` (docs/reference/test-engine.md): an engine on a new, empty board whose chat agent is the test reply agent
// (adapters/agent/test-reply.mjs). The board is in memory and is gone when the process ends, so the chats it serves are never in the
// owner's chats; the agent proposes no action and the engine runs none.
import { open } from './db.mjs';
import { createApi } from './api.mjs';
import { newToken } from './claim.mjs';
import { testReplyAgent } from '../adapters/agent/test-reply.mjs';

// { api, db, token, url } once listening. `agent` replaces the test reply agent only in a test of this file.
export async function startTestEngine({ port = 0, agent = testReplyAgent(), token = newToken() } = {}) {
  const db = open(':memory:');
  const api = createApi(db, { token, agent, log: () => {} });
  await new Promise((ok, no) => { api.once('error', no); api.listen(port, '127.0.0.1', ok); });
  return { api, db, token, url: `http://127.0.0.1:${api.address().port}`, close: () => api.close() };
}
