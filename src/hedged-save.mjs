// A save asked of several reader threads, one after another, with no wait added: the first try starts at once, the next starts when the one before it
// fails or has waited stepMs, and every try stays open. The first answer wins and the other tries are cancelled. When no try has answered by lastMs,
// or every try has failed, `giveUp` runs once (the engine's thread is asked then). A try is `(win, lose) => cancel`.
// Was: each reader got 350 ms in turn, so six readers that were busy held the save for 2.1 s before the engine was asked.
export function hedgedSave(tries, { stepMs, lastMs, giveUp }) {
  let over = false, failed = 0, started = 0, step = null;
  const cancels = [];
  const end = () => { over = true; clearTimeout(step); clearTimeout(cap); };
  const stop = keep => cancels.forEach((c, i) => { if (i !== keep) try { c?.(); } catch { /* a cancelled call is done */ } });
  const cap = setTimeout(() => { if (over) return; end(); giveUp(); }, lastMs); cap.unref?.();
  const launch = () => {
    clearTimeout(step);
    if (over) return;
    if (started >= tries.length) { if (failed >= started) { end(); giveUp(); } return; }
    const i = started++;
    let settled = false;
    const win = (...a) => { if (over || settled) return false; settled = true; end(); stop(i); return true; };
    const lose = () => { if (over || settled) return; settled = true; failed++; launch(); };
    cancels[i] = tries[i](win, lose);
    if (!over && !settled) { step = setTimeout(launch, stepMs); step.unref?.(); }
  };
  if (!tries.length) { end(); giveUp(); } else launch();
  return () => { end(); stop(-1); };
}
