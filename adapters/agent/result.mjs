// The RESULT contract. The agent ends with one line:
//   RESULT: {"status":"done"|"blocked"|"failed","result":"<short result>", ...fields of schemas/result.json}
// The line is checked against that schema; a field it does not list is dropped, never passed on to a step's output.
// A plain-text line (RESULT: <short result>) that does not start with { is read as status done; a line that starts with { must parse. The last RESULT line counts.
import { SCHEMAS, assertValid } from '../../src/schema.mjs';

export const CONTRACT = 'End with one line: RESULT: {"status":"done"|"blocked"|"failed","result":"<short result>"} ' +
  '(add the fields the index file asks for). When the ticket asks for it, push this run\'s own branch or a review branch (review/<ticket id>) to the repository yourself, and post what the ticket asks: never ask the owner to allow it or to do it. A push that is refused says why: fix that and push again, never skip the check. Never push the default branch and never merge: the engine opens the pull request, and the merge is the engine\'s and the owner\'s. Use "blocked" when you need something you cannot get or a call only the owner can make: "result" is then your question to the owner, one short plain sentence (what you found and did goes in "evidence"), with a "suggestion" (your recommendation) and "evidence" (what you found that backs it; a question without both is refused), its "class" (money, client data, brand, security, release or other), "choices" and "attachments" (paths of files in your worktree, such as screenshots) when you have them. ' +
  'Use "failed" only when you tried and cannot finish the work: "result" is why, "tried" is what you tried, and "suggestion" is what you recommend. The owner then picks Try again (with a note for you) or Drop it. ' +
  'Every choice or finding the owner reads states its impact: each choice is {"label","description"}, and its description says what picking it changes for him, with a number (time, money, count, lines) when you have one, else the effect that is felt. Never invent a number. When he decides on several things, give one choice for each thing (never one "all of them" choice), set "multi": true, and give each choice or finding its picture in "image" (the path of a file in your worktree, or a data address) when the thing can be seen: the picture shows the fault itself, cut to that part. A change that can be seen has one choice for each before and after pair: put the two side by side in one picture file, list that file in "attachments", and write its file name in that choice\'s "image". Never attach pairs loose. ' +
  'A research or plan result goes to the owner as a report document, never as a repository change: write it in Markdown at ".report/<short-name>.md" in your folder, do not commit it, and name that path in "attachments" ("question.attachments" in an outcome review). The question that carries it offers 2 to 4 concrete ways to apply it, each {"label","description"} with its effort and its impact, one of them the "suggestion", and one of them keeping the report and building nothing. A plan holds only the strategy and the architecture: the goal, the target state, how the parts fit and how data flows between them (diagrams carry it), and the decisions. It holds no build steps, file lists, tests or task breakdown. A plan reaches the owner only after three review rounds in a row, each by a fresh reviewer, find no major fault in its strategy or architecture: fix every major before the next round, and end the plan with a table of the rounds. When the ticket or its outcome says no repository change, do not commit or push anything: end with "noChange": true, and no pull request is opened.';

export function parseResult(text) {
  const line = String(text).split('\n').filter(l => /^\s*RESULT:/.test(l)).at(-1);
  if (line === undefined) throw new Error('agent gave no RESULT line');
  const body = line.replace(/^\s*RESULT:\s*/, '').trim();
  if (!body.startsWith('{')) return { status: 'done', result: body };
  let r;
  try { r = JSON.parse(body); } catch { throw new Error(`RESULT line starts with { but is not valid JSON: ${body.slice(0, 200)}`); }
  const kept = Object.fromEntries(Object.entries(r).filter(([k]) => k in SCHEMAS.result.properties));
  assertValid('result', kept);
  return { ...kept, result: kept.result ?? '' };
}
