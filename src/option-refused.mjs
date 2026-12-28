// The text of a command's refusal of an option the running engine copy does not know yet (a fix merged but not released).
// The last form is the usage line of a release that knew only `--github-limit wait`, before `refused` existed. The usage line of `questions check` before `chat-replies` existed names only `chat-opens|pages`.
export const OPTION_REFUSED = /ERR_PARSE_ARGS_UNKNOWN_OPTION|Unknown option '--|place it at the end of the command after '--'|at parseArgs \(node:|unknown command: |usage: status --github-limit wait(?!\|)|usage: questions check chat-opens\|pages/;

// A tool that refuses to count until its measuring has finished says so ("only 0 of 214 things have a size yet"): that is a wait, not a fault.
export const SOURCE_PENDING = /\bonly \d+ of \d+\b[^\n]*\byet\b/i;
