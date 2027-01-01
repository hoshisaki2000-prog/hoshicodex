export const defaultAgentThreads = 4;
export const maxAgentThreads = 20;

export function agentThreads(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= maxAgentThreads
    ? value : defaultAgentThreads;
}

// This policy lives in the site database, never in a member's workspace.
export function createAgentPolicy(db, ApiError) {
  function current() {
    const stored = db.prepare("SELECT value FROM preferences WHERE name='agent-policy'").get()?.value;
    let policy;
    try { policy = JSON.parse(stored || '{}'); } catch {}
    return { maxThreads: agentThreads(policy?.maxThreads) };
  }
  function update(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !Object.hasOwn(body, 'maxThreads') ||
        !Number.isSafeInteger(body.maxThreads) || body.maxThreads < 1 || body.maxThreads > maxAgentThreads) {
      throw new ApiError(400, '每个对话的子代理数量须为 1 至 20 的整数。');
    }
    const policy = { maxThreads: body.maxThreads };
    db.prepare("INSERT OR REPLACE INTO preferences VALUES ('agent-policy',?)").run(JSON.stringify(policy));
    return policy;
  }
  return { current, update };
}
