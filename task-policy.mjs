export const defaultConcurrentTasks = 2;
export const maxConcurrentTasks = 20;

export function concurrentTasks(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= maxConcurrentTasks
    ? value : defaultConcurrentTasks;
}

// Administrators manage one site policy; each account keeps its own task count.
export function createTaskPolicy(db, ApiError) {
  function current() {
    const stored = db.prepare("SELECT value FROM preferences WHERE name='task-policy'").get()?.value;
    let policy;
    try { policy = JSON.parse(stored || '{}'); } catch {}
    return { maxConcurrentTasks: concurrentTasks(policy?.maxConcurrentTasks) };
  }
  function update(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !Object.hasOwn(body, 'maxConcurrentTasks') ||
        !Number.isSafeInteger(body.maxConcurrentTasks) || body.maxConcurrentTasks < 1 ||
        body.maxConcurrentTasks > maxConcurrentTasks) {
      throw new ApiError(400, '每个账号最大同时运行任务数须为 1 至 20 的整数。');
    }
    const policy = { maxConcurrentTasks: body.maxConcurrentTasks };
    db.prepare("INSERT OR REPLACE INTO preferences VALUES ('task-policy',?)").run(JSON.stringify(policy));
    return policy;
  }
  return { current, update };
}
