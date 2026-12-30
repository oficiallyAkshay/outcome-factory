// Sign in to an app with the owner's Google login, so he signs in to no app himself (docs/reference/browser.md, "Sign in with Google").
// The engine does this, never the agent of a run. Pure flow: the page (a driver), the loading and removing of the Google login, the clock and
// the log are given, so no test needs a browser. It never types a password or a code, never gets past a captcha, and takes no permission
// beyond name, email and profile: a page that wants more stops the sign-in with a reason.
//
// driver: { open(url), snapshot() -> { url, text, accounts: [{ label }], permissions: [text] }, press(kind, arg) -> boolean, wait(ms) }
//   kinds: 'google' (the app's Sign in with Google button), 'account' (arg: the label of the account), 'allow' (the consent button).
// google: { load(), remove() }  the Google login is loaded for the sign-in and is out of the worker browser when this returns, in every case.
import { sleep } from './time.mjs';
export const GOOGLE_HOST = 'accounts.google.com';
export const OK_PERMISSION = /email|personal info|\bname\b|profile|openid/i;
export const WIDER_PERMISSION = /contacts|calendar|drive|gmail|files|manage|delete|send|photos|youtube|admin|location|phone|birthday|read.*(?:mail|messages)/i;
export const CAPTCHA = /captcha|not a robot|unusual traffic|prove you.re human/i;
const CODE = /verification code|2-step|two-factor|enter (?:the|your) code|one-time/i;

// What a Google page is: 'password' | 'captcha' | 'code' | 'chooser' | 'consent' | 'signed-out' | 'other'.
export function kindOfPage(snap) {
  const text = String(snap?.text ?? '');
  if (CAPTCHA.test(text)) return 'captcha';
  if (CODE.test(text)) return 'code';
  if (/enter your password|type your password|show password/i.test(text)) return 'password';
  if (/wants to access your google account|sign in to .* with google|choose what .* can access/i.test(text) && (snap.permissions ?? []).length) return 'consent';
  if ((snap.accounts ?? []).length) return 'chooser';
  if (/email or phone|sign in\s*$|to continue to/i.test(text)) return 'signed-out';
  return 'other';
}

const STOPS = { password: 'a password page', captcha: 'a captcha', code: 'a code page' };

// { ok: true } | { ok: false, why, reason }. why: 'none' (the app has no Sign in with Google), 'google-signed-out', 'password', 'captcha', 'code',
// 'permission', 'account', 'failed'.
// The tab is closed first (closeTab): an open page can set a Google cookie again right after the removal. A removal that fails is tried
// again (`tries`, `waitMs` apart) before the login counts as stuck.
export async function signInWithGoogle(o = {}) {
  const r = await flow(o);
  try { await o.closeTab?.(); } catch { /* the browser may be gone; the removal below decides */ }
  for (let i = 0; ; i++) {
    try { await o.google.remove(); return r; }
    catch {
      if (i + 1 >= (o.tries ?? 3)) return { ok: false, why: 'failed', reason: 'the Google login could not be taken out of the worker browser', stuck: true };
      await sleep(o.waitMs ?? 500);
    }
  }
}

// The page after each wait, until it shows the signed-in mark (then { in: true }) or `steps` pages were read.
export async function* pagesOf({ driver, signedIn, steps, waitMs }) {
  for (let i = 0; i < steps; i++) {
    await driver.wait(waitMs);
    const snap = await driver.snapshot();
    if (await signedIn(snap)) { yield { in: true }; return; }
    yield { snap };
  }
}

async function flow({ app, settings = {}, driver, google, signedIn, steps = 8, waitMs = 500 }) {
  try {
    await google.load();
    await driver.open(settings.signInAddress || settings.address);
    let last = null; const pressed = [];
    if (!await driver.press('google')) return { ok: false, why: 'none', reason: `${app} has no Sign in with Google on its sign-in page` };
    pressed.push('google');
    for await (const { snap, in: done } of pagesOf({ driver, signedIn, steps, waitMs })) {
      if (done) return { ok: true };
      let host = ''; try { host = new URL(snap.url).hostname; } catch { /* about:blank */ }
      if (host !== GOOGLE_HOST) { last = pressed.length > 1 ? 'returned to the app signed out' : 'is still on the app\'s own page'; continue; } // the sign-in goes on or it times out below
      const kind = kindOfPage(snap);
      last = `stayed on a Google page (${kind})`;
      if (STOPS[kind]) return { ok: false, why: kind, reason: `Google asks for ${STOPS[kind]}; the engine never types or passes it` };
      if (kind === 'signed-out') return { ok: false, why: 'google-signed-out', reason: 'this Mac is signed out of Google' };
      if (kind === 'chooser') {
        const labels = snap.accounts.map(a => a.label);
        const pick = settings.google ? labels.find(l => l.toLowerCase().includes(String(settings.google).toLowerCase())) : labels.length === 1 ? labels[0] : null;
        if (!pick) return { ok: false, why: 'account', pick: !settings.google, reason: settings.google ? `the account named in the settings is not among the ${labels.length} signed in` : `${labels.length} Google accounts are signed in and the settings name none` };
        await driver.press('account', pick); pressed.push('account');
      } else if (kind === 'consent') {
        const wide = snap.permissions.filter(p => WIDER_PERMISSION.test(p) || !OK_PERMISSION.test(p));
        if (wide.length) return { ok: false, why: 'permission', reason: `${app} asks for more than name, email and profile (${wide.length} more)` };
        await driver.press('allow'); pressed.push('allow');
      }
    }
    return { ok: false, why: 'failed', reason: `${app} did not show its signed-in mark after the Google sign-in (${last ?? 'no page was read'}; pressed: ${pressed.join(', ')})` };
  } catch (e) {
    if (e?.googleOut) return { ok: false, why: 'google-signed-out', reason: e.reason ?? 'this Mac is signed out of Google' };
    return { ok: false, why: 'failed', reason: String(e?.message ?? e).slice(0, 160) };
  }
}
