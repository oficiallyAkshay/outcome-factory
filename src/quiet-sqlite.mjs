// node:sqlite warns that it is experimental on every start, before any of our code runs. Node prints a warning from its own
// 'warning' listener a tick later, so this wraps that listener: the SQLite notice is dropped, every other warning still prints,
// and --no-warnings (no listener) still silences all. Imported first by bin/of.mjs, before anything loads node:sqlite.
for (const print of process.listeners('warning')) {
  process.off('warning', print);
  process.on('warning', w => { if (!(w?.name === 'ExperimentalWarning' && /^SQLite /.test(w.message))) print(w); });
}
