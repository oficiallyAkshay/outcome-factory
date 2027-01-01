// What kind of alarm each alarm family is, a leaf (it imports no engine file) so the board and the tests read the same table.
// A family is the key up to its first colon; for an `engine:` key it is the first two parts (`engine:restart`). A family may
// also be listed by its first two parts when one part of it needs another class (`burst:cost`); that entry wins.
//   owner: only the owner can clear it; `todo` says what he does.
//   wait:  it ends by itself at a stated time (`until`).
//   fix:   everything else, and every family not listed.
import { sameClock } from './time.mjs';

const owner = todo => ({ class: 'owner', todo });
const WAIT = { class: 'wait' }, FIX = { class: 'fix' };

export const ALARM_CLASSES = {
  // owner: only he can clear it
  'engine:claude-login': owner('Sign in to Claude again: run outcome-factory claude login.'),
  'engine:claude-credit': owner('Add credit to the Anthropic account, or sign in with the Claude plan.'),
  'engine:restart': owner('Restart the engine so the changed setting takes effect.'),
  'engine:sign-in-access': owner("Give the engine's program Full Disk Access in System Settings, Privacy and Security, so it can read the Chrome cookie file."),
  'engine:refused': owner('Give the engine the permission the refused call needs, or remove the call from the settings.'),
  'engine:config': owner('Correct or add the setting the alarm names.'),
  'slot-counts': owner('Set the count with outcome-factory slots set <name> <n>, or put the settings file back to the number the alarm names.'),
  'engine:instructions-edited': owner('Keep or revert the edited instruction line in the board folder.'),
  'engine:instructions-unreadable': owner('Make the instruction file readable by the engine.'),
  'engine:blob-disk': owner('Free disk space, or set minFreeGb lower: the move of stored files goes on at the next hourly pass.'),
  'engine:blob-lost': owner('Copy the named file back from the files folder of a snapshot, or of the second copy.'),
  'engine:phone-public': owner('Turn the public phone address off: tailscale funnel --https=<port> off.'),
  'budget': owner('Raise the GitHub Actions budget, or wait for the next billing month.'),
  'pause': owner('Lift the pause when you are ready: starts stay held until then, or until the guard or the accounts clear it.'),
  'capacity': owner('Add an account or credit, or wait: new runs start again at the time the alarm names.'),
  'billing': owner('Fix the billing of the code host account, then answer its question.'),
  'burst:cost': owner('Start the burst again after you check what it cost.'),
  'sheet-update': owner('Run the commands the alarm names on the other Mac, then wait one ask cycle for its new sheet.'),
  'homeless': owner('Give each named ticket a parent outcome in a work stream, or move it to Backlog.'),
  'unknownrepo': owner('Add the repository to adapters.repos, or give the ticket another repo label.'),
  'alarm-unfiled': owner('Give the engine a tracker and an open outcome under filing.alarms, or fix the named cause yourself.'),
  'railway-only': owner('Set the Railway slots above 0, or take the repository out of remoteSlots.railwayOnly.'),
  'spillproof': owner('Remove the leak Spillproof found in the repository, then ask for the switch to public again.'),
  // wait: ends by itself at its `until`
  'op-limit': WAIT, // 1Password's read limit: the hold in src/secrets.mjs ends by itself at the time the alarm names
  'engine:github-limit': WAIT,
  'engine:tracker-limit': WAIT,
  'engine:load': WAIT,
  'restarted': WAIT,
  'restuck': WAIT,
  'burst:railway:failing': WAIT,
  // fix: listed so that a raise of a family nobody listed is a fault of the table, never a silent default
  'engine:stuck': FIX, 'engine:outage': FIX, 'engine:stalled': FIX, 'engine:remote-down': FIX, 'engine:receiver': FIX, 'engine:job-refused': FIX, 'engine:browser': FIX, 'engine:read-fell-back': FIX,
  'engine:tick': FIX, 'engine:sign-in': FIX, 'engine:uncaught': FIX, 'engine:front-dies': FIX, 'engine:update': FIX, 'engine:snapshot': FIX, 'engine:runaway-rows': FIX, 'engine:command': FIX, 'engine:filing-hook': FIX,
  'engine:github-poll': FIX, 'engine:webhook-door': FIX, 'hook-lost': FIX, 'engine:write-bypass': FIX, 'engine:alarm-fix': FIX, 'engine:fault': FIX, 'engine:step': FIX, 'engine:ask': FIX,
  'fix-release': FIX, 'burst': FIX, 'fault-record': FIX, 'proofs-stuck': FIX, 'ghpoll': FIX, 'report': FIX, 'base-moved': FIX,
  'trial': FIX, 'earlier-pr': FIX, 'tracker': FIX, 'saved': FIX, 'nolocal': FIX, 'handoff': FIX, 'handback': FIX, 'withdrawn': FIX, 'heat': FIX,
  'slots': FIX, 'placefail': FIX, 'event': FIX, 'stuck': FIX, 'start': FIX, 'line-links': FIX, 'keys': FIX, 'tick': FIX,
  'done-write': FIX, 'clonometer': FIX, 'spillproof-pin': FIX, 'question': FIX,
  'answer': FIX, 'qf': FIX, 'af': FIX, 'pf': FIX, 'owed': FIX, 'unfiled-named': FIX, 'engine-unfiled': FIX, 'off-tracker': FIX, 'start-ask': FIX, 'ring': FIX, 'release-read': FIX, 'unchanged': FIX, 'engine:stops-selftest': FIX, 'canceled-refused': FIX, 'sheet': FIX, 'sheet-names': FIX,'filing-owed': FIX, 'unserved': FIX, 'pull-unmatched': FIX, 'stale': FIX,
};

// The alarms of the merges an older engine made: nothing raises them now, so no pass counts, files or keeps one.
export const OLD_MERGE_ALARM = /^(?:merge-stuck|rearm|behind|held|disarm|disarmfail|disarmwait):|^engine:config:github-merge-pool$/;
export const CLASSES = ['owner', 'wait', 'fix'];
export const WAIT_DEFAULT_MS = 10 * 60_000; // the end of a wait raise whose writer knows none

export function familyOf(key) {
  const parts = String(key).split(':');
  return parts[0] === 'engine' && parts.length > 1 ? `engine:${parts[1]}` : parts[0];
}
// The table entry of a key: its first two parts when listed (burst:cost), else its family.
export function entryOf(key) {
  const parts = String(key).split(':');
  return ALARM_CLASSES[parts.slice(0, 2).join(':')] ?? ALARM_CLASSES[familyOf(key)] ?? null;
}
export const isListed = key => entryOf(key) !== null;
export const todoOf = key => entryOf(key)?.todo ?? null;

// A refused call is the owner's, unless the engine holds a sign-in for that kind of call that was not tried (the guard records
// that on the alarm): then it is a fix. A 404 or 410 of a thing the settings name is a bad setting, so the owner's.
export function refusedClass({ untried = false, status = null, named = false } = {}) {
  if ((status === 404 || status === 410) && named) return 'owner';
  return untried ? 'fix' : 'owner';
}

// The class of a raise. `explicit` is a writer's own class (only the three are taken); a refused call and a short fault follow
// the rules above; the table decides the rest, and a family the table does not list is a fix.
export function classOf(key, { short = false, refused = null, explicit = null } = {}) {
  if (refused) return refusedClass(refused);
  const base = CLASSES.includes(explicit) ? explicit : entryOf(key)?.class ?? 'fix';
  return base === 'fix' && short ? 'wait' : base;
}

// A cause holds no ticket, pull request, run, count or time: a word with a digit in it goes, and so does a `#` number.
export function cleanCause(text) {
  return sameClock(text).replace(/#\d+/g, ' ').split(':')
    .map(seg => seg.split(/\s+/).filter(w => w && !/\d/.test(w)).join('-').toLowerCase().replace(/[^a-z-]+/g, '').replace(/-+/g, '-').replace(/^-|-$/g, ''))
    .filter(Boolean).join(':');
}
// The cause of a raise: the family plus what failed. A refused call names the call and the HTTP status.
export function causeOf(key, given = null, refused = null) {
  const family = familyOf(key);
  const parts = [family];
  if (refused?.call) parts.push(cleanCause(refused.call) || 'call', ...(refused.status != null ? [String(Number(refused.status) || 0)] : []));
  else if (given) {
    const clean = cleanCause(given);
    if (clean && clean !== family) parts.push(clean.startsWith(`${family}:`) ? clean.slice(family.length + 1) : clean);
  }
  return parts.join(':');
}
