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
    sessionId: res.session_id ?? init.session_id ?? null,
    model: init.model ?? null,
    costUsd: res.total_cost_usd ?? res.cost_usd ?? null,
    turns: res.num_turns ?? null,
    durationMs: res.duration_ms ?? null,
    usage: usageOf(u, res.total_cost_usd ?? res.cost_usd),
  };
}

// Token counts by kind, their total (tokens) and the cost (cost_usd): the account pool can count any of them.
function usageOf(u, cost) {
  const usage = {
    input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
  };
  return { ...usage, tokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite, cost_usd: cost ?? 0 };
}
