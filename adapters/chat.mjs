// The chat adapter. Two ways to post:
// - a Slack-style incoming webhook (or any JSON endpoint): { webhook }; it cannot reply in a thread;
// - the Slack Web API: { token, channel }; post(text, { thread }) replies in that thread.
// post returns { ok, ts, thread }: thread is where replies to this post go.
import { DEFAULT_POLICY } from '../src/policy.mjs';
const SLACK = 'https://slack.com/api/chat.postMessage';

export function chat({ webhook = process.env.OF_CHAT_WEBHOOK, token = process.env.OF_CHAT_TOKEN, channel = process.env.OF_CHAT_CHANNEL, fetchImpl = fetch, policy = DEFAULT_POLICY } = {}) {
  return {
    name: 'chat',
    async post(text, { thread } = {}) {
      if (token && channel) {
        const body = { channel, text, ...(thread ? { thread_ts: thread } : {}) };
        const r = await fetchImpl(SLACK, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(policy.callTimeout) });
        const j = await r.json();
        if (!j.ok) return { ok: false, error: j.error ?? 'unknown' };
        return { ok: true, ts: j.ts, thread: thread ?? j.ts };
      }
      if (!webhook) return { ok: false, error: 'no chat configured' };
      const r = await fetchImpl(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(policy.callTimeout) });
      return { ok: r.ok };
    },
  };
}
