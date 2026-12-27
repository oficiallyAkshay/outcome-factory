// The one list of what a credential looks like. The engine's outbound screen (src/screen.mjs) and the cells (cell/receiver/index.mjs, cell/mac.mjs)
// all read it; the cell image copies this file beside the receiver (cell/Dockerfile), so it imports nothing.
// Each entry has no global flag, so `.test` is safe to repeat; `globalShapes` makes the copies that replace.
export const KEY_SHAPES = [
  /\b(sk|ghp|gho|lin_api|xox[bp])[_-][A-Za-z0-9]{16,}/,
  /\bsk-(?:ant|proj)-[A-Za-z0-9_-]{8,}/, // Anthropic, OpenAI project keys
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/, // Stripe secret and restricted keys
  /\bgithub_pat_[A-Za-z0-9_]{20,}/, /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub fine-grained and classic tokens
  /\bnpm_[A-Za-z0-9]{30,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{35}/, // Google API key
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bops_[A-Za-z0-9_-]{20,}/, // 1Password service-account tokens
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i, // an Authorization header value
  /\beyJ[A-Za-z0-9_-]{40,}/, // a JWT
];
export const globalShapes = () => KEY_SHAPES.map(p => new RegExp(p.source, p.flags.includes('g') ? p.flags : `${p.flags}g`));
export const looksLikeCredential = text => KEY_SHAPES.some(p => p.test(String(text ?? '')));
