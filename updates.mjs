import { readFileSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';

const project = 'hoshisaki2000-prog/hoshicodex';
const releasePage = 'https://github.com/' + project + '/releases';
const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
export const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).version;

function newer(candidate) {
  const running = version.split('.').map(Number);
  for (const [i, part] of candidate.split('.').entries()) {
    if (Number(part) !== running[i]) return Number(part) > running[i];
  }
  return false;
}

async function githubRelease(ApiError) {
  let data;
  try {
    const response = await fetch('https://api.github.com/repos/' + project + '/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'HoshiCodex/' + version },
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
    });
    if (response.status === 403 || response.status === 429) {
      throw new ApiError(503, 'GitHub 暂时限制了请求，请稍后重新检查。');
    }
    if (!response.ok) throw new Error();
    data = await response.json();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, '暂时无法访问 GitHub，请检查服务器网络后重试。');
  }
  const tag = data?.tag_name;
  if (typeof tag !== 'string' || tag[0] !== 'v' || !versionPattern.test(tag.slice(1)) ||
      data.draft || data.prerelease || !Array.isArray(data.assets)) {
    throw new ApiError(502, 'GitHub 上暂时没有可识别的稳定版本。');
  }
  const asset = name => data.assets.find(item => item.name === name && item.state === 'uploaded' &&
    item.browser_download_url === releasePage + '/download/' + tag + '/' + name);
  const zip = asset('hoshicodex.zip');
  const signature = asset('hoshicodex.zip.sig');
  return {
    version: tag.slice(1),
    name: String(data.name || tag).slice(0,200),
    notes: String(data.body || '').slice(0,8000),
    publishedAt: data.published_at,
    url: releasePage + '/tag/' + tag,
    available: newer(tag.slice(1)),
    installable: Boolean(zip && zip.size > 0 && zip.size <= 16 * 1024 * 1024 &&
      signature?.size === 64 && [zip, signature].every(item => /^sha256:[a-f0-9]{64}$/.test(item.digest))),
  };
}

// The privileged installer accepts only a version. It fetches and verifies
// the signed release independently and never receives a URL or shell input.
function requestInstall(socketPath, target, ApiError) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const fail = () => {
      socket.destroy();
      reject(new ApiError(503, '无法连接更新服务，请检查服务器上的更新组件。'));
    };
    socket.setTimeout(8000, fail);
    socket.once('error', fail);
    socket.once('end', fail);
    socket.once('connect', () => socket.write(target + '\n'));
    let result = '';
    socket.on('data', chunk => {
      result += chunk;
      if (result.length > 32) return fail();
      if (!result.includes('\n')) return;
      socket.destroy();
      if (result === 'OK\n') return resolve();
      reject(new ApiError(409, result === 'BUSY\n' ? '已有更新正在安装。' : '更新服务拒绝了此版本，请重新检查。'));
    });
  });
}

export function createUpdates(ApiError, busy) {
  const socketPath = process.env.PANEL_UPDATE_SOCKET;
  const statusFile = new URL('../update-status.json', import.meta.url);
  let submitting = false;
  let checking;
  let checkedAt = 0;
  let cached;

  function state() {
    const result = {
      current: version, status: 'idle',
      canInstall: Boolean(socketPath && statSync(socketPath, { throwIfNoEntry:false })?.isSocket()),
    };
    if (!socketPath) return result;
    let record;
    try {
      record = JSON.parse(readFileSync(statusFile,'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return result;
      throw new ApiError(503, '暂时无法读取更新进度。');
    }
    const {status, message, target, updatedAt} = record;
    if (!versionPattern.test(target) || !Number.isFinite(updatedAt)) return result;
    if (status === 'installing' && Date.now() - updatedAt > 300000) {
      return {...result, status:'failed', target, updatedAt, message:'更新超时，请核对服务状态后重试。'};
    }
    return {...result, status, target, updatedAt, message};
  }

  function locked() {
    return submitting || state().status === 'installing';
  }

  async function check() {
    if (cached && Date.now() - checkedAt < 10000) return cached;
    checking ??= githubRelease(ApiError).finally(() => { checking = null; });
    cached = await checking;
    checkedAt = Date.now();
    return cached;
  }

  async function install(target, authorized) {
    if (typeof target !== 'string' || !versionPattern.test(target) || !newer(target)) {
      throw new ApiError(400,'请选择比当前版本更新的正式版。');
    }
    if (!state().canInstall) throw new ApiError(503,'此服务器尚未启用在线更新。');
    const latest = await check();
    if (!authorized()) throw new ApiError(401,'请重新登录。');
    if (latest.version !== target || !latest.installable) {
      throw new ApiError(409,'发布版本已变更或缺少签名，请重新检查。');
    }
    if (locked()) throw new ApiError(409,'已有更新正在安装。');
    if (busy()) throw new ApiError(409,'还有任务或模型请求在进行，请等它们完成后再更新。');
    submitting = true;
    try {
      await requestInstall(socketPath,target,ApiError);
      return state();
    } finally {
      submitting = false;
    }
  }

  return {state, locked, check, install};
}
