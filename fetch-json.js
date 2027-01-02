// Bound both the connection and the response body. A suspended mobile request
// must release polling/sending locks even when fetch has already seen headers.
// Mutations are never retried automatically; the server may have accepted them.
export async function fetchJSON(url, options = {}, timeoutMs = 20_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    let data;
    try { data = await response.json(); }
    catch (error) {
      if (controller.signal.aborted) throw error;
      if (response.ok) throw invalidResponse();
      data = {};
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      if (response.ok) throw invalidResponse();
      data = {};
    }
    return { response, data };
  } catch (error) {
    if (controller.signal.aborted) {
      const timeout = new Error('连接超时，请检查网络和任务状态后重试');
      timeout.name = 'TimeoutError';
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function invalidResponse() {
  const error = new Error('服务器响应不完整，请检查任务状态后重试');
  error.name = 'ResponseError';
  return error;
}
