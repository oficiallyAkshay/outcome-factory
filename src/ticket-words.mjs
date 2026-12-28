// A pull request's title and body carry no ticket number. Whoever wrote them, the engine takes out the ids and the lines that only
// link a ticket ("Closes ...", "Part of ...") before they stay on GitHub. The engine closes the ticket itself from its own record of the
// pull request (src/pull-record.mjs), so nothing here is needed for that.
// A ticket id: a team key and a number. A standard's number (UTF-8, SHA-256, ISO-8601, RFC-1234) is no ticket.
const ID = '\\b(?!(?:UTF|SHA|ISO|RFC|ES|MD|CVE|TLS|HTTP|CVSS|GPT|COVID)-)[A-Z][A-Z0-9]{1,9}-\\d+\\b';
const LINK_LINE = new RegExp(`^[ \\t>*-]*(?:closes?|closed|fix(?:es|ed)?|resolves?|resolved|part of|refs?|related to)\\b[^\\n]*${ID}[^\\n]*(?:\\n|$)`, 'gim');
const BARE = new RegExp(`[ \\t]*[(\\[]?${ID}[)\\]]?`, 'g');
// A line that holds the id for a reader of the release notes (scripts/release-notes.mjs) stays: the Outcome line.
const KEEP = /^[ \t]*Outcome:/i;

export const hasTicketWords = text => new RegExp(ID).test(String(text ?? '').split('\n').filter(l => !KEEP.test(l)).join('\n'));

export function scrubTicketWords(text) {
  const kept = [], out = [];
  String(text ?? '').split('\n').forEach(l => { if (KEEP.test(l)) { out.push(`\u0000${kept.length}\u0000`); kept.push(l); } else out.push(l); });
  const clean = out.join('\n').replace(LINK_LINE, '').replace(BARE, '').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n');
  return clean.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[i]).replace(/^\s+|\s+$/g, '').replace(/\s+([,.;:])/g, '$1');
}
