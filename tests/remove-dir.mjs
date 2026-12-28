// Remove a test's temp folder when a late writer (an engine child that outlives the kill) may still add files to it.
// A plain recursive remove fails with ENOTEMPTY when a file appears while it runs; retry, then leave the folder to the system's temp clean-up.
import { rmSync } from 'node:fs';

export function removeDir(dir, rm = rmSync) {
  for (let i = 0; i < 20; i++) {
    try { rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); return true; }
    catch (e) { if (e.code !== 'ENOTEMPTY' && e.code !== 'EBUSY') throw e; }
  }
  return false;
}
