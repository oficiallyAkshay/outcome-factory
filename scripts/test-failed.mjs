// A test reporter for scripts/test.mjs: it writes "fail <file>" for each failed test and "done <file>" for each file that ran to its end in a
// process of its own, so the runner knows which files to run once more and that no other file was cut off. For the shared process, whose
// tests have no such end, scripts/test-guard.mjs writes END after the last test when nothing was left changed.
// Node gives the file that holds the test, also for one loaded by scripts/test-shared.mjs. Each line is written at once and Node gets nothing
// to write: a write under way in the shared process reads as something a test left open, and with --test-force-exit a late line is lost.
import { appendFileSync } from 'node:fs';

export const END = 'end';
export const put = line => { if (process.env.OF_TEST_FAILED_LIST) appendFileSync(process.env.OF_TEST_FAILED_LIST, `${line}\n`); };
export default async function* failedFiles(source) {
  for await (const { type, data } of source) {
    if (type === 'test:fail' && data.todo === undefined && data.skip === undefined) put(`fail ${data.file ?? '?'}`);
    else if (type === 'test:summary' && data.file) put(`done ${data.file}`);
  }
}
