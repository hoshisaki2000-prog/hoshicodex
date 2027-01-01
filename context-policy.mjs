export const contextModes = ['adaptive', 'early', 'standard'];
export const defaultSessionLimit = 100;

export function compactAt(usage, mode) {
  return Math.max(1, Math.floor(usage.limit * (mode === 'early' ? 0.65 : 0.85)));
}

export function compactAfterCalls(mode, limit = defaultSessionLimit) {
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
