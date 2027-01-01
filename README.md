# HoshiCodex

在自己的 Linux 服务器上运行 Codex，从手机或电脑浏览器发起任务、查看实时步骤、审阅改动、下载工作区文件。Dot 可以主动发来问候和任务跟进，也能把讨论转为待发送的任务草稿。

这是基于官方 Codex CLI 的第三方单用户面板。你可以下载项目，在自己的服务器上安装、配置和运行。每个实例有独立的登录密码、工作区、对话记录和 API 提供商。

[下载部署包](https://github.com/hoshisaki2000-prog/hoshicodex/releases/latest/download/hoshicodex.zip) · [配置模型](#连接模型) · [更新与备份](#更新与备份)

## 快速部署

准备一台使用 systemd 的 Linux 服务器，建议至少 2 GB 内存和 3 GB 可用磁盘。安装脚本面向 Debian 12 和 Ubuntu 24.04，支持 x86_64 和 ARM64。已在 Debian 12 ARM64 上验证安装及升级。

1. 给面板分配一个独立域名，将 DNS 记录指向服务器。
2. 放行 TCP 80 和 443，允许服务器访问 Node.js 下载站、npm 仓库及你的 API 提供商。
3. 将下方的 `chat.example.com` 换成自己的域名。如果服务器已经用 Nginx 提供网站，先看 [Nginx 配置](#已有-nginx-的服务器)。

### 安装面板

```bash
sudo apt update
sudo apt install -y git curl ca-certificates xz-utils bubblewrap caddy python3 openssl
git clone https://github.com/hoshisaki2000-prog/hoshicodex.git
cd hoshicodex
sudo bash deploy/install.sh chat.example.com
```

使用 ZIP 时将其解压，进入包含 `deploy/` 的目录执行最后一条命令即可。首次安装需要输入两次登录密码，长度为 12 至 128 位。输入时终端会隐藏字符。

脚本会校验并安装独立的 Node.js 24 运行时，按锁文件安装官方 Codex CLI、构建前端、生成随机加密主密钥，并注册和启动 `hoshicodex.service`。首次启动时，面板只在 `127.0.0.1:18151` 提供 API。

### 启用 HTTPS

将生成的站点配置引入 Caddy，以下命令可以重复运行。

```bash
site='import /opt/hoshicodex/current/Caddyfile'
if ! sudo grep -qxF "$site" /etc/caddy/Caddyfile; then
    printf '\n%s\n' "$site" | sudo tee -a /etc/caddy/Caddyfile >/dev/null
fi
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl enable --now caddy
sudo systemctl reload caddy
```

Caddy 会自动申请和续期 TLS 证书。打开 `https://chat.example.com`，用刚设置的密码登录。手机浏览器可以将页面添加到主屏幕。

### 已有 Nginx 的服务器

沿用现有 Nginx 和域名证书。安装依赖时去掉 `caddy`，照常克隆仓库、运行安装脚本，然后在项目目录中执行以下命令。

```bash
sudo cp deploy/nginx.conf /etc/nginx/conf.d/hoshicodex.conf
sudoedit /etc/nginx/conf.d/hoshicodex.conf
sudo nginx -t
sudo systemctl reload nginx
```

在编辑器里将 `chat.example.com` 全部替换为安装时填写的域名，确认 `ssl_certificate` 和 `ssl_certificate_key` 指向实际证书。自定义反向代理时请保留原始 Host，覆盖客户端发来的 X-Real-IP，关闭 API 响应缓冲，并且只从 `/opt/hoshicodex/current/dist` 提供静态文件。

## 连接模型

在「设置 → API 提供商 → 添加提供商」里填写自己的配置。

| 字段 | 填写方式 |
| --- | --- |
| 提供商名称 | 便于识别的名称，例如 OpenAI |
| API 地址 | 公网 HTTPS 接口根地址，例如 `https://api.openai.com/v1` |
| 接口协议 | 支持 Responses 或 Chat Completions，优先使用 Responses |
| API 密钥 | 在所选提供商处申请的密钥 |
| 模型 ID | 点「获取模型」后选择，或手动输入账号有权限使用的模型 ID |

点「测试连接」，确认收到回复后点「保存并启用」。测试会消耗少量 API 用量。首个配置会自动启用，后续切换从下一条消息生效。要执行文件操作，请选择支持流式响应和工具调用的模型。

可以先发送「在工作区创建 hello.txt，写入 Hello」。在「工作区文件」查看并下载结果。方案模式始终只读，普通任务可在「设置 → 对话与权限」切换只读或可编辑。

## 聊天与数据

- **Codex** 支持接续对话、图片与文本附件、任务排队、中断、实时步骤和文件改动。切换提供商后继续已有对话，对话上下文会发送给新提供商。
- **Dot** 使用同一个活跃模型，单独保存对话。默认每天北京时间 09:00 问候，任务完成后会跟进。主动问候可能产生模型费用，可在 Dot 设置中关闭。Dot 的文本回复和连接测试使用临时只读会话。
- **权限** 由单个登录密码保护整个实例。普通 Linux 服务账号运行面板，bubblewrap 隔离面板数据库和 systemd 凭据，Codex 工具按工作区写入或只读策略运行。只向可信使用者提供登录权限。
- **存储** API 密钥使用 AES-256-GCM 加密。SQLite、会话记录、图片和工作区文件保存在服务器上，备份时应一并保护。

## 更新与备份

进入「设置 → 检查更新」，面板会查询 GitHub Releases 最新正式版，显示版本号、发布时间和更新说明。等任务及 Dot 回复结束，点击「立即更新」并确认。安装时服务会短暂重启，保留对话、模型配置和工作区。更新完成后保存草稿，点「刷新页面」。

服务端通过独立的 systemd 套接字安装更新。它只接受版本号，从本仓库获取正式发布包和签名，校验 SHA-256 和 Ed25519 签名。切换后若新服务无法通过健康检查，会自动恢复上一版程序。应用更新保留服务器本地的运行时、更新服务和站点配置。

从 v0.2.0 升级时，先安装 Python 3 和 OpenSSL 3，再按下方手动更新步骤运行一次安装脚本，以启用「检查更新」。运行环境或 Codex CLI 版本变化时也需手动更新。

| 路径 | 用途 |
| --- | --- |
| `/etc/hoshicodex/` | 面板来源地址、初始登录密码哈希和提供商加密主密钥 |
| `/var/lib/hoshicodex/state/` | SQLite 数据库、会话和图片 |
| `/var/lib/hoshicodex/.codex/` | 官方 CLI 的对话上下文 |
| `/var/lib/hoshicodex/workspace/` | 任务读写的工作区 |
| `/opt/hoshicodex/current/` | 当前程序、静态页面、运行时链接和生成的 Caddy 配置 |

备份时先等进行中的任务结束，再停止服务。将两个数据目录一起备份到受保护的位置。恢复时需要同一份 `provider-master` 才能读取已保存的 API 密钥。

```bash
sudo systemctl stop hoshicodex
sudo sh -c 'umask 077; tar -C / -czf "/root/hoshicodex-$(date +%Y%m%d-%H%M%S).tar.gz" etc/hoshicodex var/lib/hoshicodex'
sudo systemctl start hoshicodex
```

从 Git 安装的实例，在原项目目录中更新。ZIP 用户下载新版并解压到新目录，重新运行安装命令。安装脚本复用密码、主密钥和数据，保留上一版程序。使用 Caddy 时重新加载站点配置。

```bash
git pull --ff-only
sudo bash deploy/install.sh chat.example.com
sudo systemctl reload caddy
```

## 故障排查

```bash
sudo systemctl status hoshicodex --no-pager
sudo journalctl -u hoshicodex -n 50 --no-pager
curl -fsS http://127.0.0.1:18151/api/me
```

- 健康的服务会向未登录请求返回 `authenticated: false` 和版本号。若本机正常而网页返回 502，核对反向代理的目标和服务端口。
- 无法在线更新时，检查 `systemctl status hoshicodex-update.socket`，并确认服务器可以访问 GitHub API 和发布附件下载域名。签名不匹配时安装会中止。
- 登录时提示来源无效，检查访问域名和 `/etc/hoshicodex/panel.env` 中的 `PANEL_ORIGIN` 是否一致。面板使用 HTTPS 安全 Cookie。
- 遇到 `bwrap` 或 user namespace 启动错误，确认宿主机允许创建非特权用户命名空间。部分受限容器会禁用这项功能。Ubuntu 24.04 开启相关限制时，安装脚本会加载面板专用的 AppArmor 配置。
- 获取模型失败时，核对 API 地址和协议。部分兼容接口需要手动填写模型 ID。只支持公网 HTTPS 提供商，本机和内网地址会被拒绝。
