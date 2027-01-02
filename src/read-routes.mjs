// Every read route of the API, in one of two groups. A route in the first answers from the database alone: the engine's own memory it
// needs is in the record of src/engine-facts.mjs, so a process with only the database gives the same answer. A route in the second
// stays with the engine, with the reason it cannot move. tests/read-routes.test.mjs fails when a read route is in neither group.
export const FROM_DATABASE = [
  '/api/version', '/api/update', '/api/tickets', '/api/tickets/:id', '/api/tickets/:id/lines/:line/proof',
  '/api/tickets/:id/why', '/api/questions', '/api/not-now', '/api/blobs/:hash', '/api/questions/:ticket/chat', '/api/chats/contracts', '/api/chats/:kind/:id', '/api/questions/:ticket/:round/page', '/api/questions/:ticket/:round/preview',
  '/api/runs', '/api/runs/:id', '/api/lanes', '/api/push', '/api/streams/:id/layout', '/api/next', '/api/stats', '/api/throughput',
  '/api/meters', '/api/cells', '/api/stream', '/api/lessons', '/api/config', '/api/config/slots', '/api/config/models', '/api/outcomes/:id/lines', '/api/metrics', '/api/waiting',
];

export const WITH_ENGINE = {
  '/api/chat-opens': 'it reads the chat press records of the engine\'s own store and is answered only by the engine',
  '/api/presses': 'it reads the press records of the engine\'s own store and is answered only by the engine',
  '/api/alive': 'it is answered only by the engine, to say it is alive and how old its last pass is',
  '/api/notes': 'it reads the release feed over the network',
  '/api/window-times': 'it reads a file beside the work database that only the engine writes',
  '/api/notes/pictures/:tag/:name': 'it reads a release picture from the release feed over the network',
  '/api/reports/:outcome': 'it asks GitHub whether each repository is private and runs the report readers',
  '/api/tickets/:id/ci': 'it asks GitHub for the checks of the pull request',
  '/api/statuses': 'it asks the tracker for its statuses',
  '/api/cells/unexplained': 'it reads the other machine (its guard) before it answers',
  '/api/phone': 'it asks the tailscale tool',
  '/api/filing': 'it asks the tracker for its labels',
  '/api/filing/check/:outcome': 'it asks the tracker for its labels',
  '/api/integrations': 'it runs each installed tool to ask its state',
  '/api/roles': 'it runs each installed tool to ask its state',
  '/api/tickets/:id/run': 'it reads the run the engine holds in memory and the place it picked for the question',
};

export const readRoutesOf = routes => routes.filter(r => r.method === 'GET').map(r => r.path);
export const unplaced = routes => readRoutesOf(routes).filter(p => !FROM_DATABASE.includes(p) && !Object.hasOwn(WITH_ENGINE, p));
export const stale = routes => [...FROM_DATABASE, ...Object.keys(WITH_ENGINE)].filter(p => !readRoutesOf(routes).includes(p));
