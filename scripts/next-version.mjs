#!/usr/bin/env node
// The version the next release gets. Every merge that changes the engine is released: the patch number goes up
// from the newest release tag. A version raised by hand in package.json (a minor or major step) wins when it is higher.
// Usage: node scripts/next-version.mjs <package version> [tag ...]   (tags such as v0.3.0; other tags are ignored)
import { pathToFileURL } from 'node:url';
import { compare } from '../src/update.mjs';

export function nextVersion(pkg, tags) {
  const released = tags.map(t => /^v(\d+\.\d+\.\d+)$/.exec(t.trim())?.[1]).filter(Boolean).sort(compare).at(-1);
  if (!released || compare(pkg, released) > 0) return pkg;
  const [major, minor, patch] = released.split('.').map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [pkg, ...tags] = process.argv.slice(2);
  if (!/^\d+\.\d+\.\d+$/.test(pkg ?? '')) { console.error('usage: next-version.mjs <x.y.z> [tag ...]'); process.exit(2); }
  console.log(nextVersion(pkg, tags));
}
