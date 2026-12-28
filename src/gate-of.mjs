// The one reader of a commit's gate check rows (re-exported by scripts/release-scope.mjs). A leaf: it imports nothing.
// The gate conclusion of a commit from GitHub: 'success', another conclusion, or null while no gate check finished. A gate that passed
// without one Linux test leg passing is 'skipped': a push to main that a newer commit replaced skips its tests (.github/workflows/gate.yml,
// step newest), and that commit is not tested, so it is never released. The same holds when its macOS test was replaced by a newer commit's.
export function gateOf(rows) {
  const last = rows.filter(r => r.name === 'gate').sort((a, b) => b.id - a.id)[0];
  if (!last || last.status !== 'completed') return null;
  if (last.conclusion !== 'success') return last.conclusion;
  if (rows.some(r => /^test-mac\b/.test(r.name ?? '') && r.conclusion === 'cancelled')) return 'skipped';
  return rows.some(r => /^test \(ubuntu/.test(r.name ?? '') && r.conclusion === 'success') ? 'success' : 'skipped';
}
