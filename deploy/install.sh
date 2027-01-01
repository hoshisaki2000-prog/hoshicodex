#!/usr/bin/env bash
# Run from a checkout or an unpacked release on a systemd host.
set -euo pipefail
umask 022
cd "$(dirname "$0")/.."

die() {
    echo "$*" >&2
    exit 1
}

[[ $EUID == 0 ]] || die '请使用 sudo bash deploy/install.sh chat.example.com'
[[ $# == 1 ]] || die '用法：sudo bash deploy/install.sh chat.example.com'
domain=$1
label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
[[ $domain =~ ^($label\.)+[a-z]{2,63}$ && ${#domain} -le 253 ]] ||
    die '请填写小写域名，如 chat.example.com，省略 https:// 与路径。'
[[ -d /run/systemd/system ]] || die '此安装脚本需要 systemd。'
for cmd in curl xz bwrap runuser flock python3 openssl; do
    command -v "$cmd" >/dev/null || die "缺少 $cmd，请先安装 README 中列出的依赖。"
done

base=/opt/hoshicodex
conf=/etc/hoshicodex
data=/var/lib/hoshicodex
install -d -m 0755 "$base"
exec 9>"$base/.install.lock"
flock -n 9 || die '已有安装任务正在运行。'
install -d -m 0700 "$conf"
if [[ -f $data/state/panel.sqlite && ! -s $conf/provider-master ]]; then
    die '已存在数据库但缺少凭据。请从同一份备份恢复 /etc/hoshicodex。'
fi
if [[ -f $data/state/panel.sqlite && ! -s $conf/password-hash ]]; then
    python3 - "$data/state/panel.sqlite" <<'PY'
import sqlite3
import sys
connection = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)
try:
    if not connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").fetchone():
        sys.exit('旧版数据库缺少 password-hash，请从同一份备份恢复 /etc/hoshicodex。')
finally:
    connection.close()
PY
fi
if ! id hoshicodex >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$data" --no-create-home --shell /usr/sbin/nologin hoshicodex
fi
[[ $(getent passwd hoshicodex | cut -d: -f6) == "$data" && $(id -gn hoshicodex) == hoshicodex ]] ||
    die '已有同名用户，账号目录或用户组不匹配。'

# A private Node runtime keeps the system version and global npm packages independent.
case "$(uname -m)" in
    x86_64) arch=x64; sha=55aa7153f9d88f28d765fcdad5ae6945b5c0f98a36881703817e4c450fa76742 ;;
    aarch64) arch=arm64; sha=58c9520501f6ae2b52d5b210444e24b9d0c029a58c5011b797bc1fe7105886f6 ;;
    *) die '支持 x86_64 和 ARM64 Linux。' ;;
esac
version=v24.18.0
runtime=node-$version-linux-$arch
tmp=$(mktemp -d "$base/.install.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
chmod 0755 "$tmp"
if [[ ! -x $base/$runtime/bin/node ]]; then
    curl -fsSL --retry 3 "https://nodejs.org/dist/$version/$runtime.tar.xz" -o "$tmp/node.tar.xz"
    printf '%s  %s\n' "$sha" "$tmp/node.tar.xz" | sha256sum -c -
    tar -xJf "$tmp/node.tar.xz" --no-same-owner -C "$tmp"
    mv "$tmp/$runtime" "$base/"
fi
export PATH="$base/$runtime/bin:/usr/sbin:/usr/bin:/sbin:/bin"

node deploy/init.mjs "$conf"

# Stage a complete build before touching the running release.
app="$tmp/app"
install -d -m 0755 "$app" "$app/deploy"
install -m 0644 -- package.json package-lock.json *.js *.mjs *.css index.html icon.svg app.webmanifest codex-*.png "$app/"
install -m 0755 deploy/codex-run "$app/deploy/"
ln -s "$base/$runtime" "$app/node"
sed "s/chat\.example\.com/$domain/g" deploy/Caddyfile > "$app/Caddyfile"
install -d -o hoshicodex -g hoshicodex -m 0700 "$tmp/build-home"
install -d -o hoshicodex -g hoshicodex -m 0700 /var/cache/hoshicodex
chown hoshicodex:hoshicodex "$app"
(
    cd "$app"
    build=(runuser -u hoshicodex -- env -i HOME="$tmp/build-home" PATH="$PATH" LANG=C.UTF-8)
    "${build[@]}" npm ci --cache /var/cache/hoshicodex --prefer-offline --no-fund --no-audit --ignore-scripts
    "${build[@]}" npm run build
    "${build[@]}" node_modules/.bin/codex --version
)
chown -hR root:root "$app"
chmod -R go-w "$app"
chmod -R a+rX "$app/dist"

cp deploy/hoshicodex.service "$tmp/unit"
if [[ -s $conf/password-hash ]]; then
    sed -i '/^LoadCredential=provider-master/a LoadCredential=password-hash:/etc/hoshicodex/password-hash' "$tmp/unit"
fi
if [[ -f /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]] &&
   [[ $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns) == 1 ]]; then
    # Nested containers may expose the host's restriction flag but lack the
    # permission to load policy. Keep installation usable in HTTP text mode.
    if command -v apparmor_parser >/dev/null &&
       install -D -m 0644 deploy/hoshicodex.apparmor /etc/apparmor.d/hoshicodex &&
       apparmor_parser -r /etc/apparmor.d/hoshicodex >/dev/null 2>&1; then
        sed -i '/^\[Service\]/a AppArmorProfile=hoshicodex' "$tmp/unit"
    else
        echo '无法加载面板 AppArmor 配置；服务启动后将检测沙箱，受限环境使用纯对话兼容模式。' >&2
    fi
fi

unit=/etc/systemd/system/hoshicodex.service
old=$(readlink "$base/current" || true)
[[ ! -f $unit ]] || cp "$unit" "$tmp/old.service"
[[ ! -f $conf/panel.env ]] || cp "$conf/panel.env" "$tmp/old.env"
release="$base/release-${tmp##*.}"
mv "$app" "$release"
switch_release() {
    ln -s "$1" "$tmp/link"
    mv -Tf "$tmp/link" "$base/current"
}
switch_release "$release"
if [[ -f $conf/panel.env ]]; then
    sed -i '/^PANEL_ORIGIN=/d' "$conf/panel.env"
fi
printf 'PANEL_ORIGIN=https://%s\n' "$domain" >> "$conf/panel.env"
install -m 0644 "$tmp/unit" "$unit"
install -m 0644 deploy/update.py deploy/release.pub "$base/"
install -m 0644 deploy/hoshicodex-update.socket deploy/hoshicodex-update@.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now hoshicodex-update.socket
systemctl enable hoshicodex.service

healthy() {
    systemctl restart hoshicodex.service || return 1
    for _ in {1..20}; do
        if systemctl is-active --quiet hoshicodex.service &&
           curl -fs --max-time 2 http://127.0.0.1:18151/api/me | grep -q '"authenticated":false'; then
            return 0
        fi
        sleep 0.5
    done
    return 1
}
if ! healthy; then
    if [[ -d $old && -f $tmp/old.service && -f $tmp/old.env ]]; then
        switch_release "$old"
        cp "$tmp/old.service" "$unit"
        cp "$tmp/old.env" "$conf/panel.env"
        systemctl daemon-reload
        systemctl restart hoshicodex.service
    fi
    die '启动失败，请查看 journalctl -u hoshicodex -n 50。'
fi
# The HTTP process keeps its existing identity and systemd restrictions. Only
# authenticated administrator tasks can enter this separate root worker.
if ! bash deploy/install-admin.sh; then
    die '面板已启动，但管理员 Root 执行服务未能启用；修复后运行 sudo bash deploy/install-admin.sh。'
fi
if [[ $old == "$base"/release-* ]]; then
    previous=$(readlink "$base/previous" || true)
    ln -sfnT "$old" "$base/previous"
    if [[ $previous =~ ^/opt/hoshicodex/release-[a-zA-Z0-9]{8}$ && $previous != "$old" && $previous != "$release" ]]; then
        rm -rf -- "$previous"
    fi
fi
echo "面板后端已启动。按 README 配置 Caddy 或 Nginx 后访问 https://$domain"
echo '首次访问请创建管理员账号，再配置 API 和模型；完成后成员即可注册。'
echo '首次安装凭据请在本机查看：sudo cat /etc/hoshicodex/setup-token'
echo '从单用户版升级时，管理员用户名为 admin，密码沿用原密码。'
