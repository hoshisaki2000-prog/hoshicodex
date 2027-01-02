# 部署与初始化

[返回首页](../README.md)

准备一台使用 systemd 的 Linux 服务器，建议至少 2 GB 内存和 3 GB 可用磁盘。安装脚本面向 Debian 12 和 Ubuntu 24.04，支持 x86_64 和 ARM64。已在 Debian 12 ARM64 上验证安装及升级。

1. 给面板分配一个独立域名，将 DNS 记录指向服务器。
2. 放行 TCP 80 和 443，允许服务器访问 Node.js 下载站、npm 仓库及你的 API 提供商。
3. 将下方的 `chat.example.com` 换成自己的域名。如果服务器已经用 Nginx 提供网站，先看 [Nginx 配置](#已有-nginx-的服务器)。

## 安装面板

```bash
sudo apt update
sudo apt install -y git curl ca-certificates xz-utils bubblewrap caddy python3 openssl
git clone https://github.com/hoshisaki2000-prog/hoshicodex.git
cd hoshicodex
sudo bash deploy/install.sh chat.example.com
```

使用 ZIP 时将其解压，进入包含 `deploy/` 的目录执行最后一条命令即可。安装过程不再要求交互输入密码；首次打开网页后创建管理员账号。

脚本会校验并安装独立的 Node.js 24 运行时，按锁文件安装官方 Codex CLI、构建前端、生成随机加密主密钥，并注册和启动普通用户运行的 `hoshicodex.service` 及独立的管理员 Root 执行套接字。首次启动时，面板只在 `127.0.0.1:18151` 提供 API。

## 启用 HTTPS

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

Caddy 会自动申请和续期 TLS 证书。打开 `https://chat.example.com`，依次完成首次安装：

1. 在服务器运行 `sudo cat /etc/hoshicodex/setup-token` 查看安装凭据，填入网页。凭据只用于首次创建管理员，避免尚未初始化的公网实例被他人抢占。
2. 创建管理员用户名和密码。用户名为 3 至 32 位字母、数字、下划线、点或短横线，以字母或数字开头；密码为 12 至 128 位。
3. 登录后自动进入 API 配置，填写并启用提供商和模型。
4. API 启用后，登录页开放「注册成员账号」。成员注册后立即登录，直接使用管理员配置的模型。

管理员可在「设置 → 成员管理」关闭注册、停用或恢复成员。停用会使该成员的登录会话失效，并停止其正在执行的任务和 Dot 回复，保留数据。手机浏览器可以将页面添加到主屏幕。

首次初始化完成后，网页和接口都不再接受创建管理员请求；成员注册不能指定管理员角色。安装凭据、密码、API 密钥和备份均应妥善保管。

## 已有 Nginx 的服务器

沿用现有 Nginx 和域名证书。安装依赖时去掉 `caddy`，照常克隆仓库、运行安装脚本，然后在项目目录中执行以下命令。

```bash
sudo cp deploy/nginx.conf /etc/nginx/conf.d/hoshicodex.conf
sudoedit /etc/nginx/conf.d/hoshicodex.conf
sudo nginx -t
sudo systemctl reload nginx
```

在编辑器里将 `chat.example.com` 全部替换为安装时填写的域名，确认 `ssl_certificate` 和 `ssl_certificate_key` 指向实际证书。自定义反向代理时请保留原始 Host，覆盖客户端发来的 X-Real-IP，关闭 API 响应缓冲，并且只从 `/opt/hoshicodex/current/dist` 提供静态文件。

## 运行环境与兼容模式

完整 Codex 工具执行需要 bubblewrap 能够创建用户/PID 命名空间并挂载私有 `/proc`。调整环境后，重启服务会重新检测执行能力。

受限容器无法提供上述能力时，服务自动进入**纯对话兼容模式**。文字对话、文本附件、Dot、账号管理和在线更新仍可使用；成员的工具执行、图片、终端和多智能体任务不可用。运行状态可在「执行权限」和「设置 → 对话与权限」查看。

兼容模式下，账号数据仍独立保存，模型由管理员统一配置；每次请求携带最近最多 24 条、合计 48,000 字符的文字历史，完整记录保存在账号数据库中。兼容模式同样要求 Node.js 24，安装脚本仍需 systemd。

启用独立 Root 执行服务后，管理员的可编辑任务可使用服务器工具；只读任务、Dot 和连接测试继续使用隔离环境或纯对话模式。权限范围见[账号与数据](usage.md#账号与数据)。

完成安装后，参阅[使用指南](usage.md)配置模型并创建任务。
