// Temporary: one line per top-level test start, end and failure, with its file.
export default async function* reporter(source) {
  for await (const e of source) {
    const d = e.data || {};
    const f = d.file ? d.file.replace(process.cwd() + '/', '') : '?';
    if (e.type === 'test:start' && d.nesting === 0) yield `START ${f} ${d.name}\n`;
    if ((e.type === 'test:pass' || e.type === 'test:fail') && d.nesting === 0) yield `DONE ${f} ${d.name}\n`;
    if (e.type === 'test:fail') { const err = d.details?.error; yield `FAIL ${f} ${d.name}: ${String(err?.cause?.message || err?.message || err).replace(/\s+/g, ' ')}\n`; }
  }
}
