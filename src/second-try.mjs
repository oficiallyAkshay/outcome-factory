// The words the test runner (scripts/test.mjs) and the readers of its log share. A leaf: it imports nothing.
// SECOND_TRY starts the line before the failed files run again; UNSTABLE is the title of the warning on a file that passed then.
export const SECOND_TRY = 'tests: second try';
export const UNSTABLE = 'unstable test';

// A log without what each job wrote before its second try: a file that failed first and passed then is no failed test. A job with no
// second try keeps every line. Lines of several jobs start with the job's name and a tab.
export function lastTry(log) {
  const lines = String(log ?? '').split('\n'), jobOf = l => /^([^\t]*)\t/.exec(l)?.[1] ?? '', from = new Map();
  lines.forEach((l, i) => { if (l.replace(/^.*\t/, '').replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, '').startsWith(SECOND_TRY)) from.set(jobOf(l), i); });
  return from.size ? lines.filter((l, i) => i >= (from.get(jobOf(l)) ?? 0)).join('\n') : lines.join('\n');
}
