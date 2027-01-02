# 更新与备份

[返回首页](../README.md)

## 在线更新

管理员进入「设置 → 检查更新」，面板会查询 GitHub Releases 最新正式版，显示版本号、发布时间和更新说明。等任务及 Dot 回复结束，点击「立即更新」并确认。安装时服务会短暂重启，保留对话、模型配置和工作区。更新完成后保存草稿，点「刷新页面」。

服务端通过独立的 systemd 套接字安装更新。它只接受版本号，从本仓库获取正式发布包和签名，校验 SHA-256 和 Ed25519 签名。切换后若新服务无法通过健康检查，会自动恢复上一版程序。应用更新保留服务器本地的运行时、更新服务和站点配置。

## 管理员 Root 组件

「设置 → 对话与权限 → 管理员权限」会提示已识别的旧版组件，并始终提供组件安装或更新命令。面板版本与服务器执行组件分别更新；网页显示新版版本号，不代表旧组件已替换。

旧安装首次启用管理员 Root 时，先完成网页更新，再运行以下命令（也可在「设置 → 对话与权限 → 管理员权限」复制）。已安装旧 Root 组件的实例，升级至 v0.7.10 或更新版本后，也需等管理员任务结束再运行，以移除旧组件的固定时长限制。

网页更新保留本机 Root 组件和 systemd 配置，因此组件需单独安装或更新。命令下载当前已安装版本的组件，并使用现有发布公钥验签；不会改变网页进程权限，无需重启网页服务。新安装自动完成。未启用时，管理员继续使用受限执行环境。

```bash
sudo /opt/hoshicodex/current/node/bin/node /opt/hoshicodex/current/admin-setup.mjs
```

Root 服务每次独立验证管理员登录会话，并在任务中定期复核；会话过期、退出或被撤销后，正在使用该会话的 Root 任务会被终止。改密码保留当前设备登录，并撤销其他设备会话。管理员 Root 的 CLI 上下文存放在 `/var/lib/hoshicodex-admin/`，与其沙箱上下文分开；跨执行环境继续对话时，会创建新 CLI 会话并携带本账号最近的文字历史。Root 默认创建的普通工作区文件允许网页服务组读写；工具显式创建的 `0600` 文件保留其权限，可能无法从网页下载。

## 旧版迁移

v0.3.0、v0.4.1、v0.4.2 和 v0.5.0 至 v0.5.5 的在线更新组件可直接更新至新版，继续使用已有服务、运行时和凭据。v0.4.0 需手动安装。

从单用户版本升级前先备份。升级后以用户名 `admin` 和原密码登录，原对话、工作区、模型和 Dot 记忆归该管理员所有，其他成员从空白空间开始。旧版登录表和密码配置会保留，以支持健康检查失败后的回退。升级后确认 API 配置，并按需要关闭公开注册。

从 v0.2.0 升级还需要先安装 Python 3 和 OpenSSL 3。运行环境、沙箱配置或 Codex CLI 版本变化时也需手动更新。

## 数据路径与备份

| 路径 | 用途 |
| --- | --- |
| `/etc/hoshicodex/` | 面板来源地址、首次安装凭据和提供商加密主密钥；升级实例保留旧密码哈希用于迁移 |
| `/var/lib/hoshicodex/state/panel.sqlite` | 全局账号、登录会话和加密 API 配置；旧版升级时也保留原管理员数据 |
| `/var/lib/hoshicodex/users/<账号 ID>/` | 该账号的 `state/` 数据库和图片、`.codex/` 上下文、`workspace/` 工作区及临时检查目录 |
| `/var/lib/hoshicodex/.codex/` | 旧版管理员的沙箱 CLI 上下文，新账号使用自己的目录 |
| `/var/lib/hoshicodex-admin/users/<管理员 ID>/.codex/` | Root 私有的管理员 CLI 上下文，需以 root 备份 |
| `/var/lib/hoshicodex/workspace/` | 旧版管理员的工作区，新账号使用自己的目录 |
| `/opt/hoshicodex/current/` | 当前程序、静态页面、运行时链接和生成的 Caddy 配置 |

备份时先等进行中的任务结束，再停止服务。将配置、账号数据和已存在的 Root 上下文目录一起备份到受保护的位置。恢复时需要同一份 `provider-master` 才能读取已保存的 API 密钥。

启用 Root 服务后，可使用以下备份命令；尚未启用的实例只需停止和启动 `hoshicodex`。先等任务结束，并在备份期间停止套接字以阻止新任务。

```bash
sudo systemctl stop hoshicodex-admin.socket hoshicodex
sudo sh -c '
  umask 077
  set -- etc/hoshicodex var/lib/hoshicodex
  if [ -d /var/lib/hoshicodex-admin ]; then set -- "$@" var/lib/hoshicodex-admin; fi
  tar -C / -czf "/root/hoshicodex-$(date +%Y%m%d-%H%M%S).tar.gz" "$@"
'
sudo systemctl start hoshicodex hoshicodex-admin.socket
```

## 手动更新

从 Git 安装的实例，在原项目目录中更新。ZIP 用户下载新版并解压到新目录，重新运行安装命令。安装脚本复用账号、安装凭据、主密钥和数据，保留上一版程序。将下方域名替换为实际域名；使用 Caddy 时重新加载站点配置。

```bash
git pull --ff-only
sudo bash deploy/install.sh chat.example.com
sudo systemctl reload caddy
```
