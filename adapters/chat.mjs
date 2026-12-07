// The chat adapter: post one line to a webhook (Slack incoming webhook or any JSON endpoint).
export function chat({ webhook = process.env.OF_CHAT_WEBHOOK, fetchImpl = fetch } = {}) {
  return {
    name: 'chat',
    async post(text) {
      if (!webhook) return false;
      const r = await fetchImpl(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
      return r.ok;
    },
  };
}
