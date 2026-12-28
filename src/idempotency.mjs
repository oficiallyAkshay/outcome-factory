// One door for the idempotency-key of every save the window sends. The key is stored before the save runs and its answer after it, so a
// save sent again after a restart lands once: a copy that finds the answer gets it again; a copy that finds the key with no answer (the
// engine stopped between the save and its answer) gets 409 `{ applied: 'unknown' }` and never runs the save a second time.
export async function once(db, route, key, res, run) {
  // Events only grow, so a save the server refused or lost (5xx: it did not land) is marked free and the next try takes the next key.
  const base = `idem:${route}:${key}`.slice(0, 280);
  let k = base;
  for (let n = 1; ; n++) {
    const done = db.event(`${k}:done`);
    if (done) return send(res, done.payload.status === 201 ? 200 : done.payload.status, done.payload.type, done.payload.body, true);
    if (db.addEvent({ key: k, source: 'ui', type: 'idempotency', payload: { route } }, { handled: true })) break;
    if (!db.event(`${k}:free`)) {
      return send(res, 409, 'application/json', JSON.stringify({ error: 'this save was already received and its answer was lost; read the board to see it', applied: 'unknown' }), true);
    }
    k = `${base}#${n}`;
  }
  const write = res.write.bind(res), end = res.end.bind(res), writeHead = res.writeHead.bind(res), parts = [];
  let status = 200, type = 'application/json';
  res.writeHead = (s, ...rest) => { status = s; const h = rest.find(x => x && typeof x === 'object'); type = h?.['content-type'] ?? res.getHeader('content-type') ?? type; return writeHead(s, ...rest); };
  res.write = (c, ...r) => { if (c) parts.push(Buffer.from(c)); return write(c, ...r); };
  res.end = (c, ...r) => {
    if (c && typeof c !== 'function') parts.push(Buffer.from(c));
    if (status >= 500) db.addEvent({ key: `${k}:free`, source: 'ui', type: 'idempotency', payload: { status } }, { handled: true });
    else db.addEvent({ key: `${k}:done`, source: 'ui', type: 'idempotency', payload: { status, type: String(type), body: Buffer.concat(parts).toString() } }, { handled: true });
    return end(c, ...r);
  };
  await run();
}

function send(res, status, type, body, replay) {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), ...(replay && { 'x-replayed': 'true' }) });
  res.end(body);
}
