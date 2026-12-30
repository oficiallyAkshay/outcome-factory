// Sign in with a 1Password Login item: the last repair step, after the new import and Sign in with Google (docs/reference/browser.md, "Sign in
// with 1Password"). The engine's code does this, never the agent of a run. Pure flow: the page (a driver), the login reader and the clock are
// given. A value is typed only while the tab is on a sign-in host the settings name, and no value is ever in a reason, an error or a record.
//
// driver: { open(url), snapshot() -> { url, text, fields: { user, password, code, captcha } }, fill(kind, value, hosts) -> boolean,
//   submit(kind, hosts) -> boolean, wait(ms) }   kinds: 'user', 'password', 'code'.
// login: async () -> { username, password, totp } | null. Read again for the one-time code, so the code is the one of now.
import { CAPTCHA } from './google-sign-in.mjs';

const WRONG = /wrong (?:password|code)|(?:incorrect|invalid) (?:user ?name|e-?mail|password|credentials|login|code)|(?:password|credentials|code)\b.{0,30}\b(?:incorrect|invalid|wrong|did(?: not|n.t) match)|couldn.t find your (?:google )?account/i;
const SENT = /(?:sent|texted|e-?mailed).{0,60}(?:code|notification|link)|(?:code|link).{0,40}(?:sent|texted|e-?mailed)|check your (?:phone|e-?mail|inbox)|tap yes|approve.{0,30}(?:phone|device)/i;

// True only for https on exactly one of `hosts` (http only for 127.0.0.1). The page script uses this same function.
export function allowedHost(url, hosts) {
  try { const u = new URL(url); return (u.protocol === 'https:' || (u.protocol === 'http:' && u.hostname === '127.0.0.1')) && hosts.includes(u.hostname); } catch { return false; }
}
const hostOf = url => { try { return new URL(url).hostname || 'a page that did not load'; } catch { return 'a page that did not load'; } };
export const noItem = app => `no 1Password item is named for ${app}: add a Login item in 1Password and name it, with its sign-in hosts, in apps.${app}.password`;

// { ok: true } | { ok: false, why, reason }. why: 'none', 'vault', 'no-item', 'captcha', 'code', 'wrong-password', 'host', 'failed'.
// The user name, the password and the code are each typed at most once.
export async function signInWithPassword({ app, settings = {}, password = {}, driver, login, signedIn, steps = 12, waitMs = 1000 }) {
  const { item, hosts = [] } = password;
  const no = (why, reason) => ({ ok: false, why, reason });
  if (!item || !hosts.length) return no('none', noItem(app));
  let got;
  try { got = await login(); } catch (e) {
    if (e?.why) return no(e.why, e.message);
    const said = String(e?.message ?? '');
    return no('vault', `the 1Password vault could not be read${/^(?:the key server answered \d+$|1Password |no 1Password )/.test(said) ? ` (${said.slice(0, 160)})` : ''}`);
  }
  if (!got) return no('no-item', `the vault has no item "${item}": add a Login item with that title`);
  if (!got.username || !got.password) return no('no-item', `the item "${item}" lacks a user name or a password`);

  let userDone = false, passDone = false, codeDone = false, away = null, stayed = false;
  // The host is looked at again right before each value; the driver checks it once more inside the page.
  const type = async (kind, value) => allowedHost((await driver.snapshot()).url, hosts) && driver.fill(kind, value, hosts);
  try {
    await driver.open(settings.signInAddress || settings.address);
    for (let i = 0; i < steps; i++) {
      await driver.wait(waitMs);
      const snap = await driver.snapshot();
      if (await signedIn(snap)) return { ok: true };
      const text = String(snap.text ?? ''), f = snap.fields ?? {};
      if (f.captcha || CAPTCHA.test(text)) return no('captcha', 'the site shows a captcha; the engine never passes one');
      if ((userDone || passDone) && WRONG.test(text)) return codeDone ? no('code', 'the site refused the one-time code') : no('wrong-password', `the site refused the user name or the password of the item "${item}"`);
      if ((userDone || passDone) && SENT.test(text)) return no('code', 'the site sent a code or a question to a phone or a mail box; the engine cannot answer it');
      if (!allowedHost(snap.url, hosts)) { away = hostOf(snap.url); continue; }
      away = null;
      stayed = passDone && !!f.password;
      if (f.code) {
        if (codeDone) continue;
        if (!got.totp) return no('code', `the site asks for a one-time code and the item "${item}" has none`);
        const fresh = await login();
        if (await type('code', fresh?.totp ?? got.totp)) { codeDone = true; await driver.submit('code', hosts); }
      } else if (f.password && !passDone) {
        if (f.user && !userDone) userDone = await type('user', got.username);
        if (await type('password', got.password)) { passDone = true; await driver.submit('password', hosts); }
      } else if (f.user && !userDone && !passDone) {
        if (await type('user', got.username)) { userDone = true; await driver.submit('user', hosts); }
      }
    }
    if (away) return no('host', `the sign-in is on ${away}, which is not a sign-in host the settings name; nothing is typed there`);
    if (stayed) return no('wrong-password', `the site did not take the password of the item "${item}": the password page stayed`);
    // The sign-in may end on a page without the mark: the app's own page is looked at once.
    if (passDone && settings.address) {
      await driver.open(settings.address);
      await driver.wait(waitMs);
      if (await signedIn(await driver.snapshot())) return { ok: true };
    }
    return no('failed', `${app} did not show its signed-in mark after the 1Password sign-in${passDone ? '' : ' (no sign-in form was found)'}`);
  } catch {
    // The message of a driver is never passed on: nothing that held a value can be in a reason.
    return no('failed', `a page of the sign-in of ${app} did not load or gave no answer`);
  }
}
