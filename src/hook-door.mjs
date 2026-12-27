// The door for GitHub's webhooks: a port of its own that answers POST /hooks/github and nothing else, so the address that is public
// never reaches the app, the API or a job (config webhooks.port; a tunnel or proxy points at it). Each message is checked by its
// signature (src/intake.mjs createHooks) before anything reads it.
import { createServer } from 'node:http';

export function hookDoor(hooks, { log = m => console.error(m) } = {}) {
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 16_384 }, async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/hooks/github') return await hooks(req, res, 'github');
      res.writeHead(404, { 'content-type': 'application/json', connection: 'close' });
      res.end('{"error":"not found"}');
    } catch (e) {
      log(`webhook door: ${e.message}`);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"internal error"}');
    }
  });
  server.maxConnections = 64;
  return server;
}
