// The text of a command's refusal of an option the running engine copy does not know yet (a fix merged but not released).
// The last form is the usage line of a release that knew only `--github-limit wait`, before `refused` existed.
export const OPTION_REFUSED = /ERR_PARSE_ARGS_UNKNOWN_OPTION|Unknown option '--|place it at the end of the command after '--'|at parseArgs \(node:|unknown command: |usage: status --github-limit wait(?!\|)/;
