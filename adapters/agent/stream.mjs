// Read the JSON lines `claude -p --output-format stream-json --verbose` prints.
// The last "result" line holds the final text, the cost, the turn count and the token usage.
export function parseStream(text) {
  let init = {}, res = null;
  for (const line of String(text).split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'system' && m.subtype === 'init') init = m;
    if (m.type === 'result') res = m;
  }
  if (!res) throw new Error('stream-json: no result line');
  const u = res.usage ?? {};
  return {
    result: res.result ?? '',
    isError: Boolean(res.is_error),
    subtype: res.subtype ?? null,
    apiStatus: Number(res.api_error_status) || null, // the HTTP status of a failed model call, when the CLI says one
    apiError: typeof res.api_error === 'string' ? res.api_error : (res.api_error?.type ?? null), // its typed name ("no_credential", "token_revoked"), when the CLI says one
    sessionId: res.session_id ?? init.session_id ?? null,
    model: init.model ?? null,
    servers: Array.isArray(init.mcp_servers) ? init.mcp_servers.map(x => ({ name: String(x?.name ?? ''), status: String(x?.status ?? '') })) : [], // the tool servers the session started, and whether each answered
    costUsd: res.total_cost_usd ?? res.cost_usd ?? null,
    turns: res.num_turns ?? null,
    durationMs: res.duration_ms ?? null,
    usage: usageOf(u, res.total_cost_usd ?? res.cost_usd),
  };
}

// The text of each assistant message of a stream, newest first. The final "result" text is empty when the session's last turn
// held no words (a background task note, a tool call): the RESULT line the agent wrote sits in an earlier message (AST-3435 gave "no RESULT line" after every resend).
export function assistantTexts(raw) {
  const out = [];
  for (const line of String(raw ?? '').split('\n')) {
    if (!line.includes('"assistant"') || !line.includes('"text"')) continue;
    try { const m = JSON.parse(line), t = m.type === 'assistant' && (m.message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim(); if (t) out.push(t); } catch {}
  }
  return out.reverse();
}

// Token counts by kind, their total (tokens) and the cost (cost_usd): the account pool can count any of them.
function usageOf(u, cost) {
  const usage = {
    input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
  };
  return { ...usage, tokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite, cost_usd: cost ?? 0 };
}

// A command cut to its first line and n characters says so with an ellipsis.
const cut = (c, n) => { const l = c.split('\n')[0]; return l.length > n || l.length < c.trim().length ? `${l.slice(0, n)}…` : l; };

// What an agent is doing, in a few plain words, from one tool call of the stream.
export function actOf(name, input = {}) {
  const f = p => String(p ?? '').split('/').filter(Boolean).slice(-2).join('/');
  const t = { Read: () => `Reading ${f(input.file_path)}`, Edit: () => `Editing ${f(input.file_path)}`, Write: () => `Writing ${f(input.file_path)}`, MultiEdit: () => `Editing ${f(input.file_path)}`,
    Grep: () => `Searching for ${String(input.pattern ?? '').slice(0, 30)}`, Glob: () => `Finding ${String(input.pattern ?? '').slice(0, 30)}`,
    Bash: () => (input.description ? String(input.description).replace(/^./, c => c.toUpperCase()) : `Running ${cut(String(input.command ?? ''), 40)}`),
    WebFetch: () => 'Reading a web page', WebSearch: () => 'Searching the web', Task: () => 'Asking a helper', Agent: () => 'Asking a helper' }[name];
  return t ? t() : String(name ?? 'Working').replace(/^mcp__[^_]+__/, '').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
}

// A stdout listener for a stream-json run: calls onAct(text) at most once in 1.5 seconds with the newest tool call.
// onText(text): the text of each assistant message, as it comes (the last one is what a later start reads).
// onInit({ sessionId, model }): the session's first (init) line, so a session that is killed later still has its id on record.
export function actWatcher(onAct, { gap = 1500, now = () => Date.now(), onText, onInit } = {}) {
  let buf = '', last = -Infinity;
  return chunk => {
    buf += chunk; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (onText && line.includes('"assistant"') && line.includes('"text"')) {
        try { const m = JSON.parse(line), t = m.type === 'assistant' && (m.message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim(); if (t) onText(t); } catch {}
      }
      if (onInit && line.includes('"init"')) {
        try { const m = JSON.parse(line); if (m.type === 'system' && m.subtype === 'init' && m.session_id) onInit({ sessionId: String(m.session_id), model: m.model ?? null }); } catch {}
      }
      if (!line.includes('tool_use')) continue;
      try {
        const m = JSON.parse(line);
        const use = m.type === 'assistant' && (m.message?.content ?? []).filter(b => b.type === 'tool_use').at(-1);
        if (use && now() - last >= gap) { last = now(); onAct(actOf(use.name, use.input)); }
      } catch {}
    }
  };
}
