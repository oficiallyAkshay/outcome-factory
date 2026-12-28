// Who owns which tab of the worker's browser, and which commands a run may not send. Pure: no browser, no socket, no clock.
// A run owns the tabs it opens and the tabs and pop-ups opened from them (`openerId`, or a session attached below an owned one).
// The engine's own planted look (a tab it opens itself) belongs to ENGINE.
export const ENGINE = '#engine';

// Commands that act on the whole browser or read or write what it keeps for every run: closing it, the cookies, downloads, its own
// process data. A run may send none of them, in any session. Only the engine sets cookies, and through the keeper, never through a relay.
const DENIED = [
  /^Browser\.(?!getVersion$)/,
  /^Storage\./,
  /^Network\.(?:getCookies|getAllCookies|setCookie|setCookies|deleteCookies|clearBrowserCookies|clearBrowserCache)$/,
  /^Page\.setDownloadBehavior$/,
  /^SystemInfo\./,
  /^IO\./,
  /^Security\.setIgnoreCertificateErrors$/,
  /^Target\.(?:exposeDevToolsProtocol|autoAttachRelated)$/,
];
export const refusal = method => {
  const m = String(method ?? '');
  if (!m) return 'no method';
  return DENIED.some(re => re.test(m)) ? `${m} acts on the whole browser` : null;
};

export class Registry {
  constructor() { this.runs = new Set(); this.tabs = new Map(); }
  start(runId) { this.runs.add(runId); }
  // A run that ended: its key stops working; its tabs stay until the clean-up ticket closes them, and they count as not owned.
  end(runId) { this.runs.delete(runId); }
  running(runId) { return runId === ENGINE || this.runs.has(runId); }
  claim(targetId, runId) { if (targetId && !this.tabs.has(targetId)) this.tabs.set(targetId, runId); return this.tabs.get(targetId) ?? null; }
  ownerOf(targetId) { return this.tabs.get(targetId) ?? null; }
  // The info of a target the browser told of: a pop-up belongs to the run that owns its opener; a target attached below a session of
  // an owned tab belongs to the same run (`parent`).
  learn(info, parent = null) {
    if (!info?.targetId) return null;
    const known = this.tabs.get(info.targetId);
    if (known) return known;
    const from = (info.openerId && this.tabs.get(info.openerId)) || (parent && this.tabs.get(parent)) || null;
    return from ? this.claim(info.targetId, from) : null;
  }
  forget(targetId) { this.tabs.delete(targetId); }
  mine(targetId, runId) { return this.tabs.get(targetId) === runId; }
  mineOf(runId) { return [...this.tabs].filter(([, r]) => r === runId).map(([t]) => t); }
  // `tabs`: the open pages the browser lists ({ targetId }); `reach`: for each live relay client { runId, targets: [targetId] } its
  // sessions reach. null when no tab is open; true when every open tab has one running owner and no client reaches another run's tab.
  owned(tabs, reach = []) {
    if (!tabs?.length) return null;
    if (!tabs.every(t => this.running(this.tabs.get(t.targetId)))) return false;
    return reach.every(c => c.targets.every(t => this.tabs.get(t) === c.runId));
  }
}
