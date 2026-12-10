// The fixed names of the adapter contract: kinds, statuses, exit codes, error codes and the version rule.
// src/contract/adapter.md documents each of them; a test keeps the two in step.

export const SUPPORTED_MAJOR = '1';
export const KINDS = Object.freeze(['count', 'label']);
export const STATUS = Object.freeze({ OK: 'ok', PARTIAL: 'partial', SKIPPED: 'skipped', FAILED: 'failed' });
export const EXIT = Object.freeze({ OK: 0, NOTHING: 1, INVALID: 2, STORE: 3, HARD: 4 });
export const EXIT_PRECEDENCE = Object.freeze([2, 3, 1, 4, 0]);
export const METRIC_NAME = /^\w[\w-]*\.[\w.-]+$/; // namespaced: "github.stars"; a bare word such as "constructor" is not a metric
export const DEFAULT_SHOW_AT = 10;
// Defaults for the summed totals; the config key `metrics.<name>.show_at` overrides each. Any other count uses DEFAULT_SHOW_AT.
export const DEFAULT_SHOW_AT_BY_METRIC = Object.freeze({ 'github.contributors': 5, 'github.watchers': 10, 'github.page_views': 50, 'github.stars': 50, 'github.references': 10 });
export const DEFAULT_STALE_AFTER_DAYS = 7;
export const BUILT_IN = Object.freeze(['github', 'clonometer', 'json', 'ecosystems']);

// `log` is info for a code that leaves the run green and error for every other; `scope` is run for the codes that end the
// whole run (exit 1, 2, 3) and source for the codes that end one source only (exit 0 and 4).
// `attempts` is the tries the core makes: 1 for a code read from an answer, 0 where no request is sent. A retry inside an
// adapter (code search) or inside the writer (a push that is not a fast-forward) is not counted here.
const row = (status, exit, action, report, attempts = 1) => Object.freeze({ status, exit, action, report, attempts, log: exit === 0 ? 'info' : 'error', scope: [1, 2, 3].includes(exit) ? 'run' : 'source' });

// One row per error code. `exit` 4 marks a hard failure; 0 means the run still ends green.
export const ERRORS = Object.freeze({
  RATE_LIMITED: row('skipped', 0, 'skip the source', 'source status line'),
  TIMEOUT: row('skipped', 0, 'skip the source', 'source status line'),
  NOT_FOUND: row('skipped', 0, 'skip the source', 'source status line'),
  LEDGER_ABSENT: row('skipped', 0, 'skip the source (no ledger yet)', 'source status line'),
  FILE_ABSENT: row('skipped', 0, 'skip the source', 'source status line'),
  SECRET_MISSING: row('skipped', 4, 'skip the source', 'source status line and job annotation', 0),
  SECRET_REJECTED: row('skipped', 4, 'skip the source, no retry', 'source status line and job annotation'),
  UNSUPPORTED_VERSION: row('skipped', 4, 'skip the source', 'source status line and job annotation', 0),
  SCHEMA_CHANGED: row('failed', 4, 'fail the source', 'source status line and job annotation'),
  BAD_RESPONSE: row('failed', 4, 'fail the source', 'source status line and job annotation'),
  BAD_KIND: row('failed', 4, 'fail the source', 'source status line and job annotation'),
  BAD_OBSERVATION: row('failed', 4, 'fail the source', 'source status line and job annotation'),
  HOST_NOT_DECLARED: row('failed', 4, 'refuse the request, fail the source', 'source status line and job annotation', 0),
  INSECURE_URL: row('failed', 4, 'refuse the request, fail the source', 'source status line and job annotation', 0),
  REDIRECT_FOREIGN: row('failed', 4, 'refuse the redirect, fail the source', 'source status line and job annotation'),
  PATH_ESCAPE: row('failed', 4, 'refuse the file, fail the source', 'source status line and job annotation'),
  ADAPTER_LOAD: row('failed', 4, 'fail the source', 'source status line and job annotation', 0),
  ADAPTER_ERROR: row('failed', 4, 'fail the source', 'source status line and job annotation'),
  CONFIG_INVALID: row('failed', 2, 'halt before any call', 'job annotation', 0),
  SAME_BRANCH: row('failed', 2, 'halt before any call', 'job annotation', 0),
  STATE_INVALID: row('failed', 2, 'halt before any call', 'job annotation', 0),
  STORE_FAILED: row('failed', 3, 'end the run, publish nothing more', 'job annotation'),
  NOTHING_COLLECTED: row('failed', 1, 'publish nothing', 'job annotation', 0),
});

export class AdapterError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
  }
}

export const isHard = (code) => ERRORS[code].exit === 4;

// `major.minor` as a string. A higher or lower minor is accepted; any other major, a missing or an unreadable version is not.
export function checkVersion(version, major = SUPPORTED_MAJOR) {
  const m = typeof version === 'string' ? /^(\d+)\.(\d+)$/.exec(version) : null;
  return Boolean(m) && m[1] === major;
}
