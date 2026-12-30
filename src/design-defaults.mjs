// The design defaults of an app in the settings (`designDefaults: { browser: true, ownerReview: "no" }`). A ticket that says only
// "Run a FULL <name> audit on <app>" then needs no more text: the browser need and the `Owner review:` line come from the app. A line the
// ticket gives itself wins. Pure.
import { readBrowser } from './browser-field.mjs';
import { reviewLine } from './roles.mjs';

// The app of the settings a ticket's text names in its audit line, or null. The name is read by its key in `apps`, any case.
export function designApp(body, apps = {}) {
  const m = /^\s*Run a FULL .{1,60}? audit on\s+`?([\w.-]+)`?/im.exec(String(body ?? ''));
  if (!m) return null;
  const name = Object.keys(apps ?? {}).find(k => k.toLowerCase() === m[1].toLowerCase());
  return name && apps[name]?.designDefaults && typeof apps[name].designDefaults === 'object' ? name : null;
}
// What the ticket gets from its app: { app, browser: bool, ownerReview: 'yes'|'no'|null }. A browser block of the ticket wins over the
// browser default, and an `Owner review:` line of the ticket wins over the review default.
export function designDefaults(body, apps = {}) {
  const app = designApp(body, apps);
  if (!app) return null;
  const d = apps[app].designDefaults;
  const block = readBrowser(body).found;
  const own = reviewLine({ body });
  const review = String(d.ownerReview ?? '').toLowerCase();
  return { app, browser: !block && d.browser === true, ownerReview: own ? null : (review === 'yes' || review === 'no' ? review : null) };
}
