import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

const standardSocket = '/run/hoshicodex-admin.sock';
const standardWorker = '/opt/hoshicodex/admin-exec.py';
const maxWorkerBytes = 64 * 1024;
// Exact official workers from v0.5.3, v0.6.1 and v0.6.6. Each was shipped
// with a fixed 31-minute lifetime; unfamiliar/custom workers stay unclassified.
const legacyWorkers = new Set([
  '8601057e2cdc03b8df9f829c0a964330b43f3715bca5622d62505bf00ddafc5e',
  'aa5afdaaf1631cbf182f404cfcab2d1ee7a68838782364142be2e963e2022363',
  '9f7b039ccb93801fd00c9b06c75fbe95c2ac1025f72135e361f480373ff3cd7d',
]);

// Observation only: never execute the worker, contact its socket or change
// authorization. False means no known legacy worker was identified, not that
// every installed component or custom executor has an unlimited lifetime.
export function inspectAdminComponents({ socketPath = standardSocket,
  workerPath = standardWorker, ownerUid = 0 } = {}) {
  const result = { legacy31MinuteLimit: false, updateRequired: false };
  if (socketPath !== standardSocket) return result;
  let descriptor;
  try {
    // NONBLOCK prevents a substituted FIFO from blocking the HTTP process;
    // NOFOLLOW rejects a substituted symlink before any content is opened.
    descriptor = openSync(workerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.uid !== ownerUid || info.mode & 0o022 ||
        info.size <= 0 || info.size > maxWorkerBytes) return result;
    // Bound the read itself in case a file grows after fstat.
    const bytes = Buffer.alloc(maxWorkerBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > maxWorkerBytes) return result;
    const digest = createHash('sha256').update(bytes.subarray(0, length)).digest('hex');
    if (legacyWorkers.has(digest)) {
      result.legacy31MinuteLimit = true;
      result.updateRequired = true;
    }
  } catch {
    // Permissions, absent files and unknown deployments do not disable Root
    // execution or establish anything about their actual task time limits.
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* Best-effort observation only. */ }
    }
  }
  return result;
}
