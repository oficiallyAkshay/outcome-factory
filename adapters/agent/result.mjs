// The RESULT contract. The agent ends with one line:
//   RESULT: {"status":"done"|"blocked"|"failed","result":"<short result>", ...other fields}
// A plain-text line (RESULT: <short result>) that does not start with { is read as status done; a line that starts with { must parse. The last RESULT line counts.
export const CONTRACT = 'End with one line: RESULT: {"status":"done"|"blocked"|"failed","result":"<short result>"} ' +
  '(add fields the index file asks for). Use "blocked" when you need something you cannot get or a call only the owner can make: "result" is then your question to the owner, with a "suggestion" (your recommendation) and "evidence" (what you found that backs it; a question without both is refused), its "class" (money, client data, brand, security, release or other), "choices" and "attachments" (paths of files in your worktree, such as screenshots) when you have them.';
const STATUSES = ['done', 'blocked', 'failed'];

export function parseResult(text) {
  const line = String(text).split('\n').filter(l => /^\s*RESULT:/.test(l)).at(-1);
  if (line === undefined) throw new Error('agent gave no RESULT line');
  const body = line.replace(/^\s*RESULT:\s*/, '').trim();
  if (!body.startsWith('{')) return { status: 'done', result: body };
  let r;
  try { r = JSON.parse(body); } catch { throw new Error(`RESULT line starts with { but is not valid JSON: ${body.slice(0, 200)}`); }
  if (!STATUSES.includes(r.status)) throw new Error(`RESULT status must be one of ${STATUSES.join(', ')}`);
  return { ...r, status: r.status, result: String(r.result ?? '') };
}
