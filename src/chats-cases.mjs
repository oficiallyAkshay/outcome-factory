// `chats check cases` (docs/reference/chats.md): how many listed chat cases have no passing test in a place they must run.
// The list is `chat.cases.list`: [{ id, places: [..] }]. The result file is `chat-cases.json` of the newest finished run of
// `chat.cases.workflow` on main of the app's repository: { app, engine, results: [{ case, place, status }] } where `app` and `engine`
// are the commits it tested and status is passed, skipped or failed. No number (a thrown error, exit 1) when there is no run, the run
// is older than 2 days, the file cannot be read, the list is empty, or the chat code of main of either repository changed since its tested commit.
export const MAX_AGE_MS = 2 * 86_400_000;
export const CHAT_CODE = /chat/i;

// deps: { run() => newest finished run on main or null ({ id, updated_at }), result(run) => text of the file,
//         changed(which, sha) => true when chat code on main of 'app' or 'engine' changed since sha }
export async function casesCount({ list, deps, now = Date.now() }) {
  if (!Array.isArray(list) || !list.length) throw new Error('the list of cases is empty (chat.cases.list)');
  const run = await deps.run();
  if (!run) throw new Error('no finished run on main');
  if (!(now - Date.parse(run.updated_at) <= MAX_AGE_MS)) throw new Error('the newest run is older than 2 days');
  let file;
  try { file = JSON.parse(await deps.result(run)); } catch (e) { throw new Error(`the result file cannot be read: ${String(e?.message ?? e).split('\n')[0]}`); }
  if (!Array.isArray(file?.results)) throw new Error('the result file has no results');
  for (const which of ['app', 'engine']) {
    if (!/^[0-9a-f]{40}$/.test(file[which] ?? '')) throw new Error(`the result file names no ${which} commit`);
    if (await deps.changed(which, file[which])) throw new Error(`the chat code of the ${which} changed since the run`);
  }
  const why = [];
  for (const c of list) {
    for (const place of c.places?.length ? c.places : ['any']) {
      const s = file.results.filter(r => r.case === c.id && (place === 'any' || r.place === place)).map(r => r.status);
      const bad = s.includes('failed') ? 'a failed test' : s.includes('passed') ? null : s.includes('skipped') ? 'a skipped test' : 'no test';
      if (bad) why.push(`${c.id} ${place}: ${bad}`);
    }
  }
  return { count: why.length, why };
}
