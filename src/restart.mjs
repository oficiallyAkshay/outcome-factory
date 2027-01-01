// The planned restart after an update: close what the engine owns, hand the running jobs over, release the claim, start the new version.
// A failure at any step must never leave a half-closed engine running (no timers, no API, a claim that blocks every new start):
// the claim is released and the process exits, with 75 under a supervisor so it starts again.
// Close the API server, never waiting on an open connection past `ms`: the stragglers are cut.
function closeApi(api, ms = 5000) {
  return new Promise(ok => {
    const t = setTimeout(() => { try { api.closeAllConnections?.(); } catch {} ok(); }, ms);
    try { api.close(() => { clearTimeout(t); ok(); }); } catch (e) { clearTimeout(t); throw e; } // a close that throws leaves no timer behind
    api.closeIdleConnections?.();
  });
}

export async function stopEngine({ sched, api, ctl, db, release, drain, endBrowser, closePresses, supervised, err = console.error, exit, hardMs = 60_000 }) {
  const hard = setTimeout(() => { err('stop timed out; exiting'); try { release(); } catch {} exit(supervised ? 75 : 1); }, hardMs);
  hard.unref?.();
  let code = 0;
  try {
    sched.close();
    api.close();
    await ctl.shutdown();
    await drain?.();
    try { await endBrowser?.(); } catch {} // the browser the engine started goes with it; an update restart (restartEngine) hands jobs over and keeps it
    try { closePresses?.(); } catch {} // a press left open when the server stops still gets its end record
    db.close();
  } catch (e) {
    err(`stop failed: ${e.message}`);
    code = supervised ? 75 : 1;
  } finally {
    clearTimeout(hard);
    try { release(); } catch {}
    exit(code);
  }
}

export async function restartEngine({ sched, api, ctl, db, release, version, drain, closePresses, log = console.log, err = console.error, supervised, spawnNew, exit, apiCloseMs }) {
  // Each step's time goes in the log line, so a late restart names the step that held it.
  const ms = {}, timed = async (name, f) => { const t = Date.now(); const r = await f(); ms[name] = Date.now() - t; return r; };
  try {
    sched.close();
    await timed('api', () => closeApi(api, apiCloseMs));
    await timed('drain', () => drain?.()); // periodic work ends or is cut at its bound before the database closes
    const { handed } = await timed('handoff', () => ctl.handoff());
    try { closePresses?.(); } catch {} // a press left open when the server stops still gets its end record
    db.close();
    release(); // the new engine must not find this one's claim
    log(new Date().toISOString(), `updated to ${version}; restarting, ${handed.length} running job(s) keep running (api ${ms.api} ms, drain ${ms.drain} ms, handoff ${ms.handoff} ms)`);
    // A supervisor (the service, the Mac app) starts the new version; on its own, the engine starts it itself.
    if (supervised) return exit(75);
    spawnNew();
    exit(0);
  } catch (e) {
    err(`restart failed: ${e.message}`);
    try { release(); } catch {}
    exit(supervised ? 75 : 1);
  }
}
