#!/usr/bin/env bash
# Bootstrap the privileged component once, outside the unprivileged web app.
set -euo pipefail
umask 022
cd "$(dirname "$0")/.."

die() { echo "$*" >&2; exit 1; }
[[ $EUID == 0 ]] || die '请使用 sudo bash deploy/install-admin.sh'
[[ $# == 0 ]] || die '用法：sudo bash deploy/install-admin.sh'
[[ -d /run/systemd/system ]] || die '此安装脚本需要 systemd。'
for command in python3 systemctl install mv; do
    command -v "$command" >/dev/null || die "缺少 $command"
done
[[ -f admin-exec.py && -f deploy/hoshicodex-admin.socket && -f deploy/hoshicodex-admin@.service ]] ||
    die '请从完整且可信的新版仓库或发布包中运行此脚本。'

python3 -ISB - <<'PY'
import grp, json, os, pathlib, pwd, stat
base=pathlib.Path('/opt/hoshicodex')
try:
    user=pwd.getpwnam('hoshicodex')
    if user.pw_dir != '/var/lib/hoshicodex' or user.pw_gid != grp.getgrnam('hoshicodex').gr_gid:
        raise ValueError()
    for path in (base, base/'current'):
        info=path.lstat()
        if info.st_uid != 0 or (not stat.S_ISLNK(info.st_mode) and info.st_mode & 0o022):
            raise ValueError()
    app=(base/'current').resolve(strict=True)
    app.relative_to(base)
    info=app.stat()
    if not app.is_dir() or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError()
    if json.loads((app/'package.json').read_text())['name'] != 'hoshicodex':
        raise ValueError()
except Exception:
    raise SystemExit('仅支持已安装到 /opt/hoshicodex 的标准部署；请先完成面板安装。')
PY

worker_tmp=$(mktemp /opt/hoshicodex/.admin-exec.XXXXXXXX)
trap 'rm -f -- "$worker_tmp"' EXIT
install -o root -g root -m 0755 admin-exec.py "$worker_tmp"
mv -Tf "$worker_tmp" /opt/hoshicodex/admin-exec.py
python3 -ISB - <<'PY'
import importlib.util, pathlib, sys
path=pathlib.Path('/opt/hoshicodex/admin-exec.py')
spec=importlib.util.spec_from_file_location('hoshicodex_admin_install_check',path)
module=importlib.util.module_from_spec(spec)
sys.modules[spec.name]=module
spec.loader.exec_module(module)
config=module.Configuration()
try:
    module.trusted_file(config,config.base/'current/node/bin/node',executable=True)
    module.trusted_file(config,config.base/'current/node_modules/@openai/codex/bin/codex.js')
except Exception:
    raise SystemExit('管理员 Root 组件未启用：当前程序或运行时不属于 root，或允许组/其他用户写入。')
PY
install -o root -g root -m 0644 deploy/hoshicodex-admin.socket deploy/hoshicodex-admin@.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now hoshicodex-admin.socket
systemctl is-active --quiet hoshicodex-admin.socket || die '管理员 Root 执行服务未能启动。'
[[ -S /run/hoshicodex-admin.sock ]] || die '管理员 Root 执行套接字未创建。'
echo '管理员 Root 执行服务已启用；成员继续使用隔离沙箱，无需重启网页服务。'
