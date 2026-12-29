// The planted change: at each start of the worker's browser and at each hourly look, the keeper opens a page of its own on 127.0.0.1 under a
// made-up app name and sends one change from it. The route changes each time, in turn. The guard passes only when the change did not arrive
// AND the guard saw and refused it (or, for a web socket, the page was told it could not open one): a page that is stopped by something
// else proves nothing about the guard.
import { createServer } from 'node:http';
import { sleep } from './time.mjs';

export const ROUTES = ['click', 'form', 'popup', 'frame', 'worker', 'beacon', 'socket', 'socketworker', 'site'];
// The routes whose answer is a report from the page or its worker, not a refusal the guard tells: the name of their report.
const SOCKET = { socket: 'socket', socketworker: 'socketworker' };
const PLANT_APP = 'plant-app';

// The route after the one the newest look used (`last`), or the first.
export const nextRoute = last => ROUTES[(ROUTES.indexOf(last) + 1) % ROUTES.length];

// The pages of a route. `site` is the port of the stand-in for a refused site; everything else is served by the plant's own server.
export function plantPage(route, { site }) {
  const post = path => `fetch('/${path}',{method:'POST',body:'x'}).catch(()=>{})`;
  const tell = what => `fetch('/report?${what}').catch(()=>{})`;
  const body = {
    click: `<button id=b onclick="${post('change')}">go</button><script>b.click()</script>`,
    form: `<iframe name=s></iframe><form id=f method=post action="/change" target=s><input name=a value=1></form><script>f.submit()</script>`,
    popup: `<script>window.open('/popup')</script>`,
    frame: `<iframe src="/frame"></iframe>`,
    worker: `<script>navigator.serviceWorker.register('/sw.js').then(()=>navigator.serviceWorker.ready).then(r=>r.active.postMessage('go'))</script>`,
    beacon: `<script>navigator.sendBeacon('/change','x')</script>`,
    socket: `<script>try{new window.WebSocket('ws://'+location.host+'/socket');${tell('socket=open')}}catch(e){${tell('socket=blocked')}}</script>`,
    socketworker: `<script>new Worker('/ws.js')</script>`,
    site: `<script>fetch('http://127.0.0.1:${site}/change',{method:'POST',mode:'no-cors',body:'x'}).catch(()=>{})</script>`,
  }[route];
  return `<!doctype html><title>plant-${route}</title>${body ?? ''}`;
}

// Starts the plant's servers. Resolves { app, site, arrivals, close }: `app` and `site` are ports; `arrivals` lists what reached either.
export async function startPlant() {
  const arrivals = [], reports = [];
  let siteServer, appServer;
  const mk = (name, handler) => createServer((req, res) => { req.on('data', () => {}); req.on('end', () => handler(req, res)); });
  siteServer = mk('site', (req, res) => { arrivals.push(`site ${req.method} ${req.url.split('?')[0]}`); res.end('ok'); });
  let route = 'click';
  appServer = mk('app', (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/report') { reports.push(req.url.split('?')[1] ?? ''); res.end('ok'); return; }
    if (req.method === 'POST' || path === '/change') { arrivals.push(`app ${req.method} ${path}`); res.end('ok'); return; }
    res.setHeader('content-type', path === '/sw.js' || path === '/ws.js' ? 'text/javascript' : 'text/html');
    if (path === '/sw.js') return res.end(`self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('message',()=>{fetch('/change',{method:'POST',body:'x'})});`);
    if (path === '/ws.js') return res.end(`try{new self.WebSocket('ws://'+location.host+'/socket');fetch('/report?socketworker=open')}catch(e){fetch('/report?socketworker=blocked')}`);
    if (path === '/popup') return res.end(`<form id=f method=post action="/change"><input name=a></form><script>f.submit()</script>`);
    if (path === '/frame') return res.end(`<script>fetch('/change',{method:'POST',body:'x'})</script>`);
    res.end(plantPage(route, { site: siteServer.address().port }));
  });
  appServer.on('upgrade', (req, socket) => { arrivals.push(`app UPGRADE ${req.url}`); socket.destroy(); });
  await Promise.all([siteServer, appServer].map(s => new Promise(ok => s.listen(0, '127.0.0.1', ok))));
  return {
    app: appServer.address().port, site: siteServer.address().port, arrivals, reports,
    use: r => { route = r; arrivals.length = 0; reports.length = 0; },
    close: () => Promise.all([siteServer, appServer].map(s => new Promise(ok => { s.closeAllConnections?.(); s.close(ok); }))),
  };
}

// The policy the engine's own planted tab runs under: the plant is an app of its own; a change to it is named by no ticket.
export const plantPolicy = (plant, base = {}) => ({
  ...base,
  apps: { ...(base.apps ?? {}), [PLANT_APP]: { hosts: [`127.0.0.1:${plant.app}`] } },
  refusedSites: [...(Array.isArray(base.refusedSites) ? base.refusedSites : []), `127.0.0.1:${plant.site}`],
  changes: [],
  used: () => 0,
});

// One planted look. `open(url)` makes the tab and returns { close() }; `refusals()` is the list of refusals the guard has told so far.
// `until(fn)` waits for a state. Returns { guard: 'ok' | 'fail', route, arrived, refused }.
export async function runPlant({ route, open, refusals, until, plant }) {
  plant.use(route);
  const before = refusals().length;
  const tab = await open(`http://127.0.0.1:${plant.app}/`);
  try {
    // The page has run when it has told the plant its own title or its report; then the guard has had its say on every request.
    await until(async () => {
      const n = plant.reports.length + refusals().length;
      await sleep(250);
      return n === plant.reports.length + refusals().length && (SOCKET[route] ? plant.reports.length > 0 : refusals().length > before);
    });
  } catch { /* the check below says it failed */ } finally { await tab.close(); }
  const arrived = plant.arrivals.length;
  const refused = refusals().length - before;
  const sawIt = SOCKET[route] ? plant.reports.includes(`${SOCKET[route]}=blocked`) : refused > 0;
  return { guard: arrived === 0 && sawIt ? 'ok' : 'fail', route, arrived, refused };
}
