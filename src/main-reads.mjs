// What the steps of many jobs ask GitHub about main, asked once. A job process starts with an empty memory, so each step asked the same
// questions again (live, 2026-12-24: 427 of 461 `gh` calls in one burst came from job processes). Two stores in the work database:
// the files of a commit (they never change, kept 30 days) and a fact about main kept for a minute or less. Of the processes that ask
// together, one asks GitHub and the others wait for its answer. Never used for a read that decides a merge (the head and the checks of
// a pull request): those go to GitHub each time.
export const SHARED_MS = 60_000;
const WAIT_MS = 15_000, STEP_MS = 100;
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function mainReads(db, { sleep: nap = sleep } = {}) {
  // Waits for the process that holds `key` to store its answer; the answer, or undefined when it ended with none or took too long.
  async function waitFor(key, got) {
    for (let waited = 0; waited < WAIT_MS; waited += STEP_MS) {
      const v = got();
      if (v !== undefined) return v;
      await nap(STEP_MS);
    }
    return got();
  }
  async function once(key, got, fetch, store) {
    const have = got();
    if (have !== undefined) return have;
    if (!db.sharedClaim(key, db.now() + WAIT_MS)) {
      const v = await waitFor(key, got);
      if (v !== undefined) return v;
    }
    try {
      const again = got(); // the holder may have finished between the two looks
      if (again !== undefined) return again;
      return await store(await fetch());
    } finally { db.sharedLetGo(key); }
  }
  return {
    // The file names of a commit, as `fetch()` gives them ({ files: [name], message }): GitHub is asked once for a repository and sha.
    commitFiles: (repo, sha, fetch) => once(`cf:${repo}:${sha}`, () => db.commitFiles(repo, sha) ?? undefined, fetch, v => { db.commitFilesPut(repo, sha, v.files, v.message); return v; }),
    // A fact about main for up to `ttl` ms (a minute at most): the parsed answer of `fetch()`. A fetch that throws stores nothing.
    shared: (key, fetch, ttl = SHARED_MS) => {
      const fresh = () => { const r = db.sharedRead(`s:${key}`); return r && db.now() - r.at < Math.min(ttl, SHARED_MS) ? JSON.parse(r.body) : undefined; };
      return once(`s:${key}`, fresh, fetch, v => { db.sharedPut(`s:${key}`, JSON.stringify(v ?? null)); return v; });
    },
  };
}
