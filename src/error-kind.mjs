// One list of the faults that are short, shared by the runner and every adapter. A short fault is one a later try
// usually clears: a network fault, a lost credential or a tool missing from PATH (an outage of the machine, held with no
// try charged), a timeout, a 5xx answer, a GraphQL fault on the server's side, a rate limit.
// A local resource fault (a locked or full database, a full disk, too many open files) is also short, and the
// run must not fail for it: the runner rethrows it so the claim lapses and the controller starts the run again.
const NET_CODES = /^(ECONN\w*|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_\w+)$/;
const LOCAL_CODES = /^(ENOSPC|EMFILE|ENFILE|ENOMEM|SQLITE_(BUSY|LOCKED|FULL|IOERR)\w*)$/;
const LOCAL_TEXT = /\bSQLITE_(BUSY|LOCKED|FULL|IOERR)\w*|database (table )?is locked|database or disk is full|disk I\/O error|\b(ENOSPC|EMFILE|ENFILE|ENOMEM)\b|no space left on device|too many open files/i;

// GitHub's and git's words for a fault on the way to the remote, or on the server's side.
const SERVER_TEXT = /something went wrong while executing your query|HTTP 50[0234]|50[234] (bad gateway|service unavailable|gateway time-?out)|connection reset|i\/o timeout|TLS handshake timeout|unexpected EOF/i;
const NETWORK_TEXT = /error connecting to|could not resolve host|dial tcp|connection (refused|timed out)|network is unreachable|unable to access(?![\s\S]*returned error: 4\d\d)|remote end hung up|early EOF|fetch failed|network error|socket hang up|temporary failure|HTTP 5\d\d|\b(ECONN\w+|ETIMEDOUT)\b/i;
// A credential the machine lost (an expired login: a 401 or these words): no ticket caused it and none can cure it, so
// it is held like an outage. A 403 is a refusal for one repository or ticket.
// Claude Code's own words for a login that is gone; the engine's alarm and `outcome-factory claude --check` read them too.
export const CLAUDE_AUTH_TEXT = /run \/login|sign in again|log in again|authentication required|failed to authenticate|invalid (api key|auth token|bearer token)|oauth (access |refresh )?token (is invalid|is no longer valid|(has )?expired|revoked)|login expired|reached its time limit|not logged in/i;
// Claude's own words for an empty credit balance: only a person can fix it (add credit, or sign in with a plan), so it is held with its own alarm.
export const CLAUDE_CREDIT_TEXT = /credit balance/i;
// Claude's words for a spent plan ("You've hit your weekly limit", "5-hour limit reached") and the pool's other limit words. A limit resets.
export const LIMIT_TEXT = /rate.?limit|usage limit|limit reached|hit your (\w+[ -])*limit|(weekly|session|5-hour|daily) limit|quota|too many requests|overloaded/i; // no bare 429 here: a number in a ticket or PR id must not read as a limit (HTTP 429 and a 429 status do, below)
const AUTH_TEXT = new RegExp(`authentication failed|could not read (username|password)|gh auth login|permission denied \\(publickey|bad credentials|${CLAUDE_AUTH_TEXT.source}`, 'i');
// Git's words for a lock another git process holds: runs of one repo contend for ref and config locks, and a retry clears it.
export const GIT_LOCK_TEXT = /cannot lock ref|could not lock config file|Unable to create '[^']*\.lock': File exists|Another git process seems to be running/i;
const RATE_TEXT = /rate limit|\bHTTP 429\b|too many requests/i; // a 429 may carry no word of a limit in its body

const msg = e => String(e?.message ?? e);

// A verdict of a review or a match check (a send-back with the reviewer's faults) is typed by what threw it, never by its words: it
// quotes the text of a page, such as a page's "Log in again" line, and that is no lost login (live, 2026-12-29: one match verdict held
// every start). A stored step keeps only its words, so the engine's own opening words of a verdict count too.
const VERDICT_TEXT = /^(The finished page does not match what the owner picked:|The review failed( \d+ times)? )/;
export const isVerdict = e => !!e && typeof e === 'object' ? !!(e.sendBack || e.reask || e.verdict) || VERDICT_TEXT.test(msg(e)) : VERDICT_TEXT.test(msg(e));
const chain = e => { const out = []; for (let x = e, i = 0; x && typeof x === 'object' && i < 3; x = x.cause, i++) out.push(x); return out; };

// An error tagged fatal at its call site (the work's own command output, an agent's result text) carries content, so
// its text is not read for local faults.
export const isLocalFault = e => chain(e).some(x => LOCAL_CODES.test(String(x.code ?? '')) || LOCAL_CODES.test(String(x.errstr ?? '')) || (x.kind !== 'fatal' && LOCAL_TEXT.test(msg(x))));
function isNetworkFault(e) {
  if (e?.claudeAuth || e?.claudeCredit) return true; // the agent's own typed report of a lost login or an empty balance (adapters/agent/cli.mjs)
  for (const x of chain(e)) {
    if (NET_CODES.test(String(x.code ?? ''))) return true;
    // A tool (gh, git, the agent) missing from PATH is a fault of the machine; sh is the shell step's own spawn, so its ENOENT is a missing folder.
    if (x.code === 'ENOENT' && /^spawn (?!sh$)/.test(String(x.syscall ?? ''))) return true;
    if (['AbortError', 'TimeoutError'].includes(x.name)) return true;
  }
  const status = Number(e?.status ?? e?.statusCode);
  if ((status >= 500 && status <= 599) || status === 401) return true;
  return NETWORK_TEXT.test(msg(e)) || AUTH_TEXT.test(msg(e));
}
// GitHub's words for a push to a repository that was archived: it is read only, so no try can clear it.
export const ARCHIVED_TEXT = /repository was archived|archived so it is read-only/i;
// GitHub's refusal of a rebase merge for a branch it cannot replay (one that holds a merge commit with resolved conflicts).
export const NO_REBASE_TEXT = /(can'?t|cannot) be rebased/i;
// GitHub's refusal of one pull request's merge: its words end with the mutation's name. It is that ticket's own fault, never
// the server's, so it holds no other run (live, 2026-12-22: "This branch can't be rebased (mergePullRequest)" held every start).
export const isMergeRefusal = e => /\((mergePullRequest|enablePullRequestAutoMerge)\)/.test(msg(e)) || NO_REBASE_TEXT.test(msg(e));
// A GraphQL error (GitHub's or Linear's) is the server's own fault unless it names a thing that is not there, or refuses one merge.
const isGraphqlFault = e => /GraphQL/i.test(msg(e)) && !isMergeRefusal(e) && !/could not resolve to|not found|not exist|forbidden|unauthori[sz]ed|permission|invalid|validation/i.test(msg(e));

// GitHub's answer cut off half way (gh: "unexpected end of JSON input"): a short GitHub fault of that one call. It is no outage of the machine.
const GITHUB_CUT_TEXT = /unexpected end of JSON input/i;

// A refusal for an archived repository is never short: no try clears it (src/archived-wait.mjs holds the step).
export const isShortFault = e => !!e && !ARCHIVED_TEXT.test(msg(e)) && (!!e.timedOut || isRateFault(e) || SERVER_TEXT.test(msg(e)) || isNetworkFault(e) || isGraphqlFault(e) || GITHUB_CUT_TEXT.test(msg(e)) || isLocalFault(e) || GIT_LOCK_TEXT.test(msg(e)));

// A git lock in one clone (a ref or config lock another git process holds) is that repository's own fault: it holds new
// starts in that repository only, whatever words of the failed command surround it (live: a fetch's "cannot lock ref").
// A network, service, rate, login or local resource fault holds the whole machine.
export const isRepoFault = e => GIT_LOCK_TEXT.test(msg(e));

// An agent that worked past its step's time limit (adapters/exec.mjs): the length of that one step, no outage, so it holds that run
// alone (live, 2026-12-24: one build at its 60 minutes held every start on the board). A git or network command's timeout still holds all.
const AGENT_TIMEOUT_TEXT = /^(?:\S*\/)?(?:claude|codex) timed out after \d+ ms\b/;
// The runner's own limit marks its error (agentTimeout), so the rule reads the mark and no wording can break it; the adapter's words still count.
export const isAgentTimeout = e => !!e?.agentTimeout || AGENT_TIMEOUT_TEXT.test(msg(e));

// A tracker's rate limit (adapters/tracker/core.mjs limitedClient: "<tracker>: rate limit, retry at ..."): it holds the steps
// that wait on the tracker, never the machine (live, 2026-12-22: one review's Linear limit held every start for an hour).
const TRACKER_LIMIT_TEXT = /^[a-z][\w-]*: rate limit\b/i;
export const isTrackerLimit = e => !!e?.tracker || TRACKER_LIMIT_TEXT.test(msg(e));

// GitHub's rate limit (primary or secondary): like a tracker's, it holds the steps that wait on GitHub, never the machine
// (live, 2026-12-22: one run's "GraphQL: API rate limit already exceeded" held 22 ready tickets). Claude's own plan limit is no part of it.
// Its limit on new pull requests has its own words (src/pr-limit.mjs), and the engine's card for it names the limit too.
const PR_LIMIT_TEXT = /was submitted too quickly|temporarily blocked from content creation/i;
export const isPrLimit = e => PR_LIMIT_TEXT.test(msg(e));
// The engine's own pace of new pull requests (src/pr-limit.mjs): a turn to wait for, no fault and no limit. It holds that step alone.
export const PR_PACE_WORDS = 'New pull requests go out one at a time, so GitHub does not refuse them';
// The same for any other write (a merge, a status, an issue): the caps of the limiter hold it, never the queue of new pull requests.
export const WRITE_PACE_WORDS = 'GitHub writes go out at the engine pace, so GitHub does not refuse them';
export const isPrPace = e => msg(e).startsWith(PR_PACE_WORDS) || msg(e).startsWith(WRITE_PACE_WORDS);
// The cause of a wait for a turn to open a pull request or write: 'queue' (the engine's pace) or 'refusal' (GitHub's limit), else null.
export const prTurnCause = e => (isPrPace(e) ? 'queue' : msg(e).startsWith(PR_REFUSAL_WORDS) || msg(e).startsWith(WRITE_REFUSAL_WORDS) ? 'refusal' : null);
// A refusal's shared wait (src/pr-limit.mjs): every run at the step waits for it, and one tries first.
export const PR_REFUSAL_WORDS = 'GitHub takes no new pull requests for now';
export const WRITE_REFUSAL_WORDS = 'GitHub takes no more writes for now';
const GITHUB_LIMIT_TEXT = /API rate limit|secondary rate limit|was submitted too quickly|temporarily blocked from content creation|GitHub takes no (?:new pull requests|more writes)/i;
// The words of a token pool command that failed (adapters/github.mjs lender).
export const POOL_FAULT_TEXT = /^the GitHub token pool command /;
export const isGithubLimit = e => !e?.claudeAuth && !e?.claudeCredit && GITHUB_LIMIT_TEXT.test(msg(e));

// A refusal no retry can clear: GitHub's "permission refused" (a 403 with no rate or write limit sign) or "not found" for a thing the
// settings name, and a setting that is refused or missing. The timed passes call a stop fault once and then wait for a change
// (src/engine-alarm.mjs guarded). A 5xx answer, a timeout, a network fault, a 401 (a lost login: held on its timer), every rate and
// write limit, and a 404 for a thing that may be made later (a branch, a check, a release not yet out) are not stop faults.
// The error carries the HTTP status (`status`) and, when the answer held a limit sign, `limited` (x-ratelimit-remaining 0 or retry-after).
// `named`: the caller reads a thing the settings name, so its 404 or 410 is a stop fault too (the error may also carry `named`).
// The one reader of an HTTP status from error text: curl ("returned error: 403"), HTTP/1.1, HTTP/2.0 and gh ("HTTP 403"), the engine's "answered 403".
const STATUS_TEXT = /\b(?:HTTP[ /]*(?:\d(?:\.\d)? )?|returned error: |answered )([1-5]\d\d)\b/i;
export const statusOf = text => Number(STATUS_TEXT.exec(String(text ?? ''))?.[1]) || undefined;
const REPO_GONE_TEXT = /\bRepository not found\b|Could not resolve to a Repository/i;
export function isStopFault(e, { named = false } = {}) {
  if (!e || e.claudeAuth || e.claudeCredit || e.timedOut || e.rateLimited || e.retryAt || e.limited) return false;
  if (e.setting === 'refused' || e.setting === 'missing') return true;
  const status = Number(e.status ?? e.statusCode) || statusOf(msg(e));
  if (status === 403) return !(isGithubLimit(e) || isPrLimit(e) || isRateFault(e));
  if (status === 404 || status === 410) return !!(named || e.named) && !isGithubLimit(e);
  return REPO_GONE_TEXT.test(msg(e)) && !isShortFault(e);
}

// A fault known to hit every run of the machine: no network, a full disk or database, no sign-in or credit for the agent, Claude's plan
// limit. Any other short fault is the fault of its own run until the same one shows on two tickets (src/controller.mjs).
// A git or gh command that hung until its limit: a stall of the network, which every run meets.
const NET_TIMEOUT_TEXT = /^(?:\S*\/)?(?:git|gh) timed out after \d+ ms\b/;
// The engine's own words when its GitHub socket does not answer (src/github-kernel-socket.mjs): a restart of the engine, no fault of
// the machine, so it holds its own run and no other start.
export const ENGINE_AWAY_TEXT = /^the engine does not answer for GitHub\b/;
export const isNetStall = e => NET_TIMEOUT_TEXT.test(msg(e));
export const isMachineFault = e => !!e && !isVerdict(e) && !GITHUB_CUT_TEXT.test(msg(e)) && !isMergeRefusal(e) && !isRepoFault(e)
  && (!!e.claudeAuth || !!e.claudeCredit || CLAUDE_AUTH_TEXT.test(msg(e)) || CLAUDE_CREDIT_TEXT.test(msg(e)) || isLocalFault(e) || isServerFault(e) || isRateFault(e) || NET_TIMEOUT_TEXT.test(msg(e)));

// A blocked answer whose reason is a passing fault (the push screen did not answer, a rate limit, a network fault or a lost sign-in) is no
// need of a machine and no question: the step waits and runs again. The reason is read as the words of an error.
const PUSH_SCREEN_TEXT = /push (screen|guard)[^.\n]{0,80}(did not answer|no answer|not answer|unanswered|could not (fetch|read|reach)|cannot (fetch|read|reach)|timed out|unreachable)|(word list)[^.\n]{0,60}(could not|cannot|unable|not fetch)/i;
// An agent that lacks a tool its brief did not allow ends with one line saying so: the next run is given the allowance, so the step waits and runs again.
// The brief's own words are one wording; an agent says the same in others ("Bash was denied", "no Bash in my tool list", "the probe was refused"),
// so a refusal verb within a line of the probe, the Bash tool or the allowed-tools list counts too (the one test for both the parse and the wait).
const REFUSE = String.raw`(?:refus|den(?:y|ied|ies)|declin|lack|block|reject|forbid|disallow|(?:cannot|can't|could not|unable to|no way to) (?:run|execute|use)|missing|disabled|(?:is|are|was|were) (?:turned )?off|not (?:run|executed|granted|enabled)|(?:do|does|did)(?: not|n't) have|not (?:allowed|permitted|available|in )|unavailable|no (?:allowance|permission|access)|without (?:an? |the )?(?:allowance|permission|access))`;
const TOOLWORD = String.raw`(?:bash|probe|allowed[- ]tools|allowance|tool list|shell|commands?|tool call|shell tool)`;
export const TOOL_REFUSAL_TEXT = new RegExp(String.raw`\bwithout an allowance for (it|them)\b|\(--allowed-tools\)|\bno allowed-tools entry\b|${REFUSE}\w*[^\n]{0,100}\b${TOOLWORD}\b|\b${TOOLWORD}\b[^\n]{0,100}${REFUSE}`, 'i');
export const isPassingFault = text => { const e = { message: String(text ?? '') }; return PUSH_SCREEN_TEXT.test(e.message) || TOOL_REFUSAL_TEXT.test(e.message) || isRateFault(e) || isServerFault(e); };
export const isRateFault = e => RATE_TEXT.test(msg(e)) || LIMIT_TEXT.test(msg(e)) || Number(e?.status ?? e?.statusCode) === 429;
export const isServerFault = e => SERVER_TEXT.test(msg(e)) || isNetworkFault(e);

// The error of a push that could not read the remote main. A network outage (the host does not resolve, the connection drops) is a
// short fault the step waits out and tries again; any other failure to read it is a refusal that names the cause.
// A fetch that finds no main ref on the remote (the host answered, the ref is not yet there): a passing fault, tried again.
const MAIN_MISSING_TEXT = /couldn't find remote ref/i;
export function mainUnread(branch, e) {
  const why = `push of ${branch} refused: the remote main cannot be read (${String(e?.message ?? e).slice(0, 200)}), so nothing was pushed`;
  return isServerFault(e) || MAIN_MISSING_TEXT.test(msg(e)) ? Object.assign(new Error(why), { kind: 'transient' }) : Object.assign(new Error(why), { kind: 'refused', faultCause: 'remote-main-unread' });
}

// The one list of error kinds, and the one ladder that sorts an error into them. A kind set on the error wins; the
// runner and the GitHub adapter both call this, so a kind added here is read the same way by both.
export const KINDS = ['transient', 'conflict', 'checks-failed', 'billing', 'refused', 'silent', 'fatal'];
export function classify(e) {
  if (KINDS.includes(e?.kind)) return e.kind;
  if (isVerdict(e)) return 'fatal';
  if (e?.rateLimited || e?.retryAt || e?.timedOut) return 'transient';
  if (e?.conflict) return 'conflict';
  if (e?.checksFailed) return 'checks-failed';
  return isShortFault(e) ? 'transient' : 'fatal';
}

// A conflict instruction from before the merge change (a rewrites mark: a rebase of main, also in a rebase-only repository) is read the new way: a merge of main, on any machine.
export const REBASE_TEXT = 'Fetch origin, rebase this branch on origin/main';
export const MERGE_TEXT = 'Fetch origin, merge origin/main into this branch (git merge origin/main, never a rebase and never a force push)';
// The diagnosed send-back of before had no conflict mark: its text names the rebase.
export const oldConflict = b => !!b?.rewrites && (!!b.conflict || String(b.text ?? '').includes(REBASE_TEXT));

// What a card says of a run whose checks GitHub started none of because the account's Actions budget is used up (src/actions-budget.mjs).
export const BUDGET_WORDS = 'GitHub started no check: the Actions budget is used up.';
