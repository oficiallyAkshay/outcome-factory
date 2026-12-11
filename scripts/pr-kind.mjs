#!/usr/bin/env node
// The kind of a pull request: one line "Kind: feature" or "Kind: fix" in its body (the pull request template holds both;
// keep one). A feature gives an app user or a developer using the public API more power; a fix is a fix or internal work.
// The release reads it to set the version (scripts/next-version.mjs); the gate check fails a pull request without one.
// Usage (the gate check): PR_BODY="<body>" node scripts/pr-kind.mjs
import { pathToFileURL } from 'node:url';

export const KINDS = ['feature', 'fix'];

// 'feature', 'fix', or null when the body names none or both.
export function kindOf(body) {
  const named = new Set([...String(body ?? '').matchAll(/^[ \t]*Kind:[ \t]*(feature|fix)[ \t]*\r?$/gim)].map(m => m[1].toLowerCase()));
  return named.size === 1 ? [...named][0] : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const kind = kindOf(process.env.PR_BODY);
  if (!kind) {
    console.error('This pull request names no kind. Keep one line in its description: "Kind: feature" (it gives an app user or a developer using the public API more power) or "Kind: fix" (fixes and internal work).');
    process.exit(1);
  }
  console.log(`kind: ${kind}`);
}
