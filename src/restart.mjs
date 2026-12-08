// The planned restart after an update: close what the engine owns, hand the running jobs over, release the claim, start the new version.
// A failure at any step must never leave a half-closed engine running (no timers, no API, a claim that blocks every new start):
// the claim is released and the process exits, with 75 under a supervisor so it starts again.
export async function restartEngine({ sched, api, ctl, db, release, version, drain, log = console.log, err = console.error, supervised, spawnNew, exit }) {
  try {
    sched.close();
    await new Promise(ok => api.close(ok));
    await drain?.(); // periodic work (a learning pass, a stray sweep) ends or is cut at its bound before the database closes
    const { handed } = await ctl.handoff();
    db.close();
    release(); // the new engine must not find this one's claim
    log(new Date().toISOString(), `updated to ${version}; restarting, ${handed.length} running job(s) keep running`);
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
