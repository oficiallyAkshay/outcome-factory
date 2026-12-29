// `chats check cases` (docs/reference/chats.md): how many chat cases have no passing test in a place they must run.
// The result is `chat-results.json` of the newest finished run of `chat.cases.workflow` on main of the app's repository (the artifact
// `chat-results`): { commits: { app, engine }, rows: [{ key, place, result }] } where result is pass, skipped or fail. The list of cases is
// the one the file holds: each key, with the places of its rows except `dom` (the in-process run the app adds to every case).
// No number (a thrown error, exit 1) when there is no run, the run is older than 2 days, the file cannot be read, the list is empty,
// or the chat code of main of either repository changed since its tested commit.
export const MAX_AGE_MS = 2 * 86_400_000;
// Chat code is a file with "chat" in its path that is not a test or a doc: those never change what the cases ran against.
export const CHAT_CODE = /^(?!(tests?|docs)\/).*chat/i;
// Where the app's chat-cases workflow runs when `chat.cases.repo` is not set: the engine's repository name with `-web`, under the same owner.
export const defaultAppRepo = engineRepo => (/^[\w.-]+\/[\w.-]+$/.test(engineRepo ?? '') ? `${engineRepo}-web` : null);

// deps: { run() => newest finished run on main or null ({ id, updated_at }), result(run) => text of the file,
//         changed(which, sha) => true when chat code on main of 'app' or 'engine' changed since sha }
export async function casesCount({ deps, now = Date.now() }) {
  const run = await deps.run();
  if (!run) throw new Error('no finished run on main');
  if (!(now - Date.parse(run.updated_at) <= MAX_AGE_MS)) throw new Error('the newest run is older than 2 days');
  let file;
  try { file = JSON.parse(await deps.result(run)); } catch (e) { throw new Error(`the result file cannot be read: ${String(e?.message ?? e).split('\n')[0]}`); }
  if (!Array.isArray(file?.rows)) throw new Error('the result file has no rows');
  const places = new Map();
  for (const r of file.rows) if (r?.key && r.place !== 'dom') places.set(r.key, [...(places.get(r.key) ?? []), r.place]);
  if (!places.size) throw new Error('the list of cases is empty (the result file holds no case)');
  for (const which of ['app', 'engine']) {
    const sha = file.commits?.[which];
    if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error(`the result file names no ${which} commit`);
    if (await deps.changed(which, sha)) throw new Error(`the chat code of the ${which} changed since the run`);
  }
  const why = [];
  for (const [id, list] of places) {
    for (const place of list) {
      const s = file.rows.filter(r => r.key === id && r.place === place).map(r => r.result);
      const bad = s.includes('fail') ? 'a failed test' : s.includes('pass') ? null : 'a skipped test';
      if (bad) why.push(`${id} ${place}: ${bad}`);
    }
  }
  return { count: why.length, why };
}
