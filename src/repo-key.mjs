// One way to turn a repository name into the engine's key for it: used where a ticket is read, where one is filed and where one is held.
// The key a repository name stands for: a key of the config, else the one key whose GitHub name is the name (owner/name, or the name
// alone: `outcome-factory` is the key `outcome-factory-engine` for owner/outcome-factory). info: the config's adapters.repos
// ({ key: { github } }). None, or several keys with that GitHub name: null (a name that matches two is never guessed).
export function repoKeyOf(name, info) {
  const want = String(name ?? '').trim().toLowerCase();
  if (!want || !info) return null;
  const keys = Object.keys(info);
  if (keys.includes(name)) return name;
  const hit = keys.filter(k => { const g = String(info[k]?.github ?? '').toLowerCase(); return g && (g === want || g.split('/').pop() === want); });
  return hit.length === 1 ? hit[0] : null;
}

// The repository a filed ticket carries, from a name and the repositories the engine has (keys: a list of keys, info: adapters.repoInfo):
// a key stays; the GitHub name of one key becomes that key; any other name becomes `fallback` (the repository of the build that
// left the part), or null when there is none. One function for the filing and for the hold of src/unstick.mjs.
export function knownRepo(name, keys, info, fallback = null) {
  if (!name) return fallback ?? null;
  if (!Array.isArray(keys)) return name; // the engine has no list of repositories here: nothing to check against
  if (keys.includes(name)) return name;
  return repoKeyOf(name, info) ?? (fallback && keys.includes(fallback) ? fallback : null);
}
