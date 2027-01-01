import { version as clientVersion } from './package.json';

const releases = 'https://github.com/hoshisaki2000-prog/hoshicodex/releases/';
const inProgress = state => state.status === 'pending' || state.status === 'installing';

export function createUpdates({api, btn, el, icon, content, nav}) {
  const badge = el('span','prefs-value','v' + clientVersion);
  nav.querySelector('[data-tab="updates"]').append(badge);
  let timer;
  let checking;
  let waitingForRestart = false;

  function close() {
    clearTimeout(timer);
  }

  function open() {
    let state = {current:clientVersion};
    let latest;
    let disconnected = 0;
    const card = el('section','setting-group update-card');
    const logo = el('img');
    logo.src = '/icon.svg';
    logo.alt = '';
    const heading = el('h3');
    const current = el('div','update-version');
    const summary = el('div','update-summary');
    summary.setAttribute('role','status');
    summary.append(heading,current);
    const message = el('p','footnote');
    const actions = el('div','update-actions');
    card.append(logo,summary,message,actions);

    const release = el('section','setting-group update-release');
    release.hidden = true;
    const link = el('a','update-link','GitHub 发布页');
    link.href = releases + 'latest';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.append(icon('diagonal'));
    content.append(card,release,link);

    function show(title, mark, note, ...buttons) {
      card.dataset.state = mark;
      heading.replaceChildren(mark === 'busy' ? el('i','spinner') : icon(mark), el('span','',title));
      current.textContent = 'HoshiCodex · 当前版本 v' + state.current;
      message.textContent = note || '';
      message.hidden = !note;
      actions.replaceChildren(...buttons);
      actions.hidden = !buttons.length;
    }

    function details() {
      const meta = el('div','update-meta');
      meta.append(el('strong','','最新稳定版 v' + latest.version));
      const date = new Date(latest.publishedAt);
      if (Number.isFinite(date.getTime())) {
        meta.append(el('time','',date.toLocaleDateString('zh-CN',{year:'numeric',month:'short',day:'numeric'})));
      }
      release.replaceChildren(meta);
      if (latest.notes) release.append(el('p','update-notes',latest.notes));
      release.hidden = false;
      if (latest.url?.startsWith(releases)) link.href = latest.url;
    }

    function confirm() {
      show('更新至 v' + latest.version + '？','download','安装时面板将短暂重启，请先保存未发送的内容。',
        btn('取消',null,render),btn('确认更新',null,install,'blue'));
    }

    function render() {
      if (!card.isConnected) return;
      badge.textContent = 'v' + state.current;
      waitingForRestart = inProgress(state);
      if (waitingForRestart) {
        show(state.status === 'pending' ? '已提交更新' : '正在安装更新','busy',
          state.message || '你可以关闭设置，稍后再回来查看进度。');
        timer = setTimeout(poll,2000);
        return;
      }
      if (state.current !== clientVersion) {
        show('面板已更新','done','保存草稿后刷新页面，载入新版界面。',
          btn('刷新页面','refresh',() => location.reload(),'blue'));
        return;
      }
      const retry = btn('重新检查','refresh',check);
      if (!latest) return check();
      if (!latest.available) {
        show(latest.version === state.current ? '已是最新版本' : '暂无可用更新','done','',retry);
        return;
      }
      if (!state.canInstall || !latest.installable) {
        show('发现新版本','download','请前往 GitHub 发布页下载部署包，手动升级。',retry);
        return;
      }
      const installButton = btn('立即更新','download',confirm,'blue');
      if (state.status === 'failed' && state.target === latest.version) {
        show('上次更新失败','error',state.message,retry,installButton);
      } else {
        show('发现新版本','download','',retry,installButton);
      }
    }

    function failure(error) {
      if (!card.isConnected || error.status === 401) return;
      show('检查更新失败','error',error.message,btn('重试','retry',() => {
        disconnected = 0;
        show('正在检查更新','busy');
        return poll();
      }));
    }

    async function check() {
      latest = null;
      release.hidden = true;
      link.href = releases + 'latest';
      show('正在检查更新','busy');
      try {
        checking ??= api('updates/check').finally(() => { checking = null; });
        state = await checking;
        if (!card.isConnected) return;
        latest = state.latest;
        details();
        render();
      } catch (error) {
        failure(error);
      }
    }

    async function poll() {
      if (!card.isConnected) return;
      try {
        const status = await api('updates');
        disconnected = 0;
        if (latest && status.current !== state.current) release.hidden = true;
        state = status;
        render();
      } catch (error) {
        if (!card.isConnected || error.status === 401) return;
        if (waitingForRestart && ++disconnected < 30) {
          show('正在重新连接','busy','等待面板重启完成…');
          timer = setTimeout(poll,2500);
        } else failure(error);
      }
    }

    async function install() {
      waitingForRestart = true;
      show('正在提交更新','busy');
      try {
        state = await api('updates/install',{version:latest.version});
        render();
      } catch (error) {
        if (!card.isConnected || error.status === 401) return;
        // The service may already be restarting when the POST connection closes.
        if (!error.status || [502,503,504].includes(error.status)) return poll();
        waitingForRestart = false;
        show('无法开始更新','error',error.message,btn('重新检查','refresh',check));
      }
    }

    show('正在检查更新','busy');
    poll();
  }

  return {open,close};
}
