// Saved text of an earlier try (its last commands, its notes) goes into a brief as quoted data, never as an order. The job client skips a
// fenced block, so the text sits in one that the text cannot close. A reader may close a block at any line that opens with the same mark,
// whatever its length, so the fence uses the mark (backticks or tildes) that no line of the text opens with, and is longer than any run of
// it inside. A text that has lines of both marks gets a zero-width space before each such mark, so no line closes the block early.
const OPENS = /^(\s*)(`{3,}|~{3,})/;
export function fenced(text) {
  let body = String(text ?? '').replace(/\n+$/, '');
  const used = ch => body.split('\n').some(l => OPENS.exec(l)?.[2][0] === ch);
  let ch = !used('`') ? '`' : !used('~') ? '~' : null;
  if (!ch) { ch = '`'; body = body.split('\n').map(l => l.replace(OPENS, '$1​$2')).join('\n'); }
  const runs = [...body.matchAll(ch === '`' ? /`+/g : /~+/g)].map(m => m[0].length);
  const mark = ch.repeat(Math.max(2, ...runs) + 1);
  return `${mark}\n${body}\n${mark}`;
}
