export const contextModes = ['adaptive', 'early', 'standard'];
export const defaultSessionLimit = 100;

export function hasFailedCompaction(message) {
  if (message?.status !== 'error') return false;
  if (message.details?.compactionFailed === true) return true;
  // Older releases saved the started compaction but discarded its error type.
  // Recognize that persisted state so upgrading can recover an existing chat.
  const latest = message.details?.compactions?.at(-1);
  return Boolean(latest && Number.isFinite(latest.at) && typeof latest.reason === 'string' && !latest.endedAt);
}

export function compactAt(usage, mode) {
  return Math.max(1, Math.floor(usage.limit * (mode === 'rollover' ? 0.8 : mode === 'early' ? 0.65 : 0.85)));
}

export function compactAfterCalls(mode, limit = defaultSessionLimit) {
  if (mode === 'rollover') return Math.max(1, limit - 1);
  if (mode === 'standard') return null;
  return Math.floor(limit * (mode === 'early' ? 0.5 : 0.75));
}

// Only pre-upgrade threads lack a request counter. Several tools can run
// in one model response, so this initial value is explicitly approximate.
export function estimateCalls(input) {
  if (!Array.isArray(input)) return 0;
  let count = 0;
  for (let i = input.length - 1; i >= 0; i--) {
    const { type, role } = input[i] || {};
    if (type === 'compaction') break;
    if (type === 'function_call_output' || type === 'custom_tool_call_output' || role === 'assistant') count++;
  }
  return count;
}
