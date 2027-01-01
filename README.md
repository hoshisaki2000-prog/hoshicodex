# HoshiCodex

在自己的 Linux 服务器上运行 Codex，从手机或电脑浏览器发起任务、查看实时步骤、审阅改动、下载工作区文件。Dot 可以主动发来问候和任务跟进，也能把讨论转为待发送的任务草稿。

这是基于官方 Codex CLI 的第三方多用户面板，可在自己的 Linux 服务器上安装。管理员统一配置 API 和模型，成员注册后直接使用，并可自行选择推理档位、快速模式和任务模式；每个账号的工作区、对话、附件、Codex 上下文和 Dot 记忆独立保存。

[下载部署包](https://github.com/hoshisaki2000-prog/hoshicodex/releases/latest/download/hoshicodex.zip) · [配置模型](#连接模型) · [更新与备份](#更新与备份)

## 快速部署

准备一台使用 systemd 的 Linux 服务器，建议至少 2 GB 内存和 3 GB 可用磁盘。安装脚本面向 Debian 12 和 Ubuntu 24.04，支持 x86_64 和 ARM64。已在 Debian 12 ARM64 上验证安装及升级。

从 v0.4.2 开始，受限容器无法创建用户/PID 命名空间或挂载私有 `/proc` 时，服务自动进入**纯对话兼容模式**，不再因为沙箱自检失败退出。文字对话、文本附件、Dot、账号管理和一键更新可用；成员之间的对话、记忆和数据仍然独立，模型仍由管理员统一配置。兼容模式不启动 CLI 或执行工具，暂不支持图片、终端、工作区执行及多智能体任务，网页「执行权限」和「设置 → 行为」会显示状态。每次请求最多携带最近 24 条、合计 48,000 字符的文字历史；完整历史继续保存在本账号数据库中。

需要完整 Codex 工具能力时，使用允许 bubblewrap 用户/PID 命名空间和私有 proc 挂载的虚拟机或宿主环境；调整环境后重启服务会重新检测。无需为了文字对话开启容器特权模式。兼容模式仍要求 Node.js 24；下面的一键安装脚本仍需要 systemd。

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

使用 ZIP 时将其解压，进入包含 `deploy/` 的目录执行最后一条命令即可。安装过程不再要求交互输入密码；首次打开网页后创建管理员账号。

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

Caddy 会自动申请和续期 TLS 证书。打开 `https://chat.example.com`，依次完成首次安装：

1. 在服务器运行 `sudo cat /etc/hoshicodex/setup-token` 查看安装凭据，填入网页。凭据只用于首次创建管理员，避免尚未初始化的公网实例被他人抢占。
2. 创建管理员用户名和密码。用户名为 3 至 32 位字母、数字、下划线、点或短横线，以字母或数字开头；密码为 12 至 128 位。
3. 登录后自动进入 API 配置，填写并启用提供商和模型。
4. API 启用后，登录页开放「注册成员账号」。成员注册后立即登录，直接使用管理员配置的模型。

管理员可在「设置 → 成员管理」关闭注册、停用或恢复成员。停用会使该成员的登录会话失效，并停止其正在执行的任务和 Dot 回复，保留数据。手机浏览器可以将页面添加到主屏幕。

首次初始化完成后，网页和接口都不再接受创建管理员请求；成员注册不能指定管理员角色。安装凭据、密码、API 密钥和备份均应妥善保管。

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

管理员在「设置 → API 提供商 → 添加提供商」里填写配置。成员只会看到当前启用的模型，不能查看密钥、测试接口、添加提供商或更换模型；服务端同样检查权限。推理档位、快速模式和任务模式由每个账号自行选择，不会更换管理员指定的模型。

| 字段 | 填写方式 |
| --- | --- |
| 提供商名称 | 便于识别的名称，例如 OpenAI |
| API 地址 | 公网 HTTPS 接口根地址，例如 `https://api.openai.com/v1` |
| 接口协议 | 支持 Responses 或 Chat Completions，优先使用 Responses |
| API 密钥 | 在所选提供商处申请的密钥 |
| 模型 ID | 点「获取模型」后选择，或手动输入账号有权限使用的模型 ID |

点「测试连接」，确认收到回复后点「保存并启用」。测试会消耗少量 API 用量。首个配置会自动启用，后续切换对所有成员的下一条消息生效，排队但尚未执行的消息也使用启动时的最新配置。要执行文件操作，请选择支持流式响应和工具调用的模型。

可以先发送「在工作区创建 hello.txt，写入 Hello」。在「工作区文件」查看并下载结果。方案模式始终只读，普通任务可在「设置 → 对话与权限」切换只读或可编辑。

### 推理强度、快速模式与持久任务

点输入栏的推理强度打开面板。管理员和成员都可调整自己的推理档位与快速模式，选择会保存到当前账号，供后续任务使用，其他账号的设置不受影响。任务模式也由用户自行选择，只作用于本次任务。所有账号仍使用管理员指定的模型。 从 v0.5.0 升级时，原先共用的档位和快速模式会作为各账号的初始设置，之后独立保存；排队任务保留提交时的个人档位与模式，启动时使用管理员当前指定的模型。

- **推理强度** 可选低、中、高、极高（`xhigh`）和 Ultra。Ultra 使用极高推理，支持时由 Codex 主动委派子任务。纯对话模式下仅使用极高推理。
- **快速模式** 可与任一档位组合，向提供商请求优先处理（`service_tier=priority`）。实际速度和费用取决于提供商。接口明确拒绝相关参数时，面板会在该任务内尝试兼容档位或普通速度，并在回复下方提示。
- **持久模式** 每个人都可单独开启，也可输入 `/persistent ` 后描述目标与完成条件。它只作用于本次任务。服务器根据模型报告的进度在原对话自动接续，合并各轮回复和活动，关闭网页后仍运行。每轮都会消耗 API 用量，点停止可中断当前轮及后续自动调用。

目标完成时任务结束。需要补充信息、进度重复、模型持续未报告状态、切换提供商或收紧权限时会暂停。排队消息在本轮结束后优先处理。单条累计回复达到一百万字符时暂停，执行器原有的单轮超时仍然生效。服务重启时保留已保存的进度，打开对话即可选择继续。纯对话模式的续做沿用文字历史限制。

## 聊天与数据

- **Codex** 支持接续对话、图片与文本附件、任务排队、中断、实时步骤和文件改动。切换提供商后继续已有对话，对话上下文会发送给新提供商。
- **Dot** 使用同一个活跃模型，单独保存对话。默认每天北京时间 09:00 问候，任务完成后会跟进。主动问候可能产生模型费用，可在 Dot 设置中关闭。Dot 的文本回复和连接测试使用临时只读会话。
- **账号与权限** 管理员统一管理 API、模型、注册开关和系统更新。成员可以调整自己的推理档位、快速模式和任务模式，并管理自己的对话、密码、指令、任务权限和 Dot 记忆。退出其他设备及修改密码仅影响本人会话。管理员的成员管理界面不提供其他账号的对话和记忆查看入口；服务器 root 和拥有备份权限的运维人员仍能访问磁盘数据。
- **隔离** 每个新账号使用独立的 SQLite 数据库、附件、工作区和 CLI 目录。Codex 工具进程通过 bubblewrap 隐藏整个面板数据目录，仅挂载本账号的工作区、CLI 上下文和只读图片；所有账号仍共享服务器 CPU、内存和外网出口。这是应用账号隔离，不是给成员提供独立虚拟服务器。
- **自定义执行器** `PANEL_RUNNER_MODULE` 仅供完整执行环境下的管理员使用；成员始终使用内置沙箱执行器，避免服务器自定义扩展赋予成员额外权限。
- **存储** API 密钥使用 AES-256-GCM 加密。SQLite、会话记录、图片和工作区文件保存在服务器上，备份时应一并保护。

## 更新与备份

管理员进入「设置 → 检查更新」，面板会查询 GitHub Releases 最新正式版，显示版本号、发布时间和更新说明。等任务及 Dot 回复结束，点击「立即更新」并确认。安装时服务会短暂重启，保留对话、模型配置和工作区。更新完成后保存草稿，点「刷新页面」。

服务端通过独立的 systemd 套接字安装更新。它只接受版本号，从本仓库获取正式发布包和签名，校验 SHA-256 和 Ed25519 签名。切换后若新服务无法通过健康检查，会自动恢复上一版程序。应用更新保留服务器本地的运行时、更新服务和站点配置。

v0.5.0 兼容 v0.3.0、v0.4.1 和 v0.4.2 的在线更新组件。已安装上述版本的管理员可在「设置 → 检查更新」直接点「立即更新」。新版的多用户隔离启动器随应用一同更新，继续使用已有服务、运行时和凭据。v0.4.0 仍需手动安装。

升级前建议备份。升级后以用户名 `admin` 和原密码重新登录，原对话、工作区、模型和 Dot 记忆归该管理员所有，其他成员从空白空间开始。账号会话使用独立表，保留旧版登录表和密码配置，健康检查失败回退后仍可登录。升级后请先确认 API 配置，并按需要关闭公开注册。新安装仍使用网页创建管理员。

从 v0.2.0 升级还需要先安装 Python 3 和 OpenSSL 3。运行环境、沙箱配置或 Codex CLI 版本变化时也需手动更新。

| 路径 | 用途 |
| --- | --- |
| `/etc/hoshicodex/` | 面板来源地址、首次安装凭据和提供商加密主密钥；升级实例保留旧密码哈希用于迁移 |
| `/var/lib/hoshicodex/state/panel.sqlite` | 全局账号、登录会话和加密 API 配置；旧版升级时也保留原管理员数据 |
| `/var/lib/hoshicodex/users/<账号 ID>/` | 该账号的 `state/` 数据库和图片、`.codex/` 上下文、`workspace/` 工作区及临时检查目录 |
| `/var/lib/hoshicodex/.codex/` | 旧版管理员的 CLI 上下文，新账号使用自己的目录 |
| `/var/lib/hoshicodex/workspace/` | 旧版管理员的工作区，新账号使用自己的目录 |
| `/opt/hoshicodex/current/` | 当前程序、静态页面、运行时链接和生成的 Caddy 配置 |

备份时先等进行中的任务结束，再停止服务。将两个数据目录一起备份到受保护的位置。恢复时需要同一份 `provider-master` 才能读取已保存的 API 密钥。

```bash
sudo systemctl stop hoshicodex
sudo sh -c 'umask 077; tar -C / -czf "/root/hoshicodex-$(date +%Y%m%d-%H%M%S).tar.gz" etc/hoshicodex var/lib/hoshicodex'
sudo systemctl start hoshicodex
```

从 Git 安装的实例，在原项目目录中更新。ZIP 用户下载新版并解压到新目录，重新运行安装命令。安装脚本复用账号、安装凭据、主密钥和数据，保留上一版程序。使用 Caddy 时重新加载站点配置。

```bash
git pull --ff-only
sudo bash deploy/install.sh chat.example.com
sudo systemctl reload caddy
```

## 故障排查

接口明确返回会话回复次数上限时，面板会在原会话压缩上下文，再继续尚未完成的请求，并保留模型和执行权限。每轮最多恢复一次；压缩超过两分钟会停止并提示重试。不支持压缩的接口或再次达到限制时，可以新建对话继续。

```bash
sudo systemctl status hoshicodex --no-pager
sudo journalctl -u hoshicodex -n 50 --no-pager
curl -fsS http://127.0.0.1:18151/api/me
```

- 健康的服务会向未登录请求返回 `authenticated: false` 和版本号。若本机正常而网页返回 502，核对反向代理的目标和服务端口。
- 无法在线更新时，检查 `systemctl status hoshicodex-update.socket`，并确认服务器可以访问 GitHub API 和发布附件下载域名。签名不匹配时安装会中止。
- 登录时提示来源无效，检查访问域名和 `/etc/hoshicodex/panel.env` 中的 `PANEL_ORIGIN` 是否一致。面板使用 HTTPS 安全 Cookie。
- v0.4.2 在沙箱不可用时自动提供纯对话兼容模式。管理员可以在「设置 → 行为」查看状态。Ubuntu 24.04 的安装脚本会尝试加载面板专用的 AppArmor 配置；容器无权加载时继续安装，执行能力以服务内实际检测为准。
- **旧版已在启动前退出的实例**：旧的 systemd `ExecStartPre` 会调用保留在本机的 `deploy/codex-run --version`。网页在线更新按设计保留该启动器，因此无法修复已经无法启动的网页。请从 Git 更新到 v0.4.2（或解压新版包）后运行一次 `sudo bash deploy/install.sh 你的实际域名`，保留已有凭据和数据并更新启动器；之后可继续使用网页一键更新。新启动器仅在读取 CLI 版本时直接执行，实际工具任务仍使用完整沙箱。
- 获取模型失败时，核对 API 地址和协议。部分兼容接口需要手动填写模型 ID。只支持公网 HTTPS 提供商，本机和内网地址会被拒绝。

## 开发与验证

使用 Node.js 24 或更新版本：

```bash
npm ci
npm test
npm run build
```

测试使用临时目录、离线 CLI 替身及连接本地模拟接口的官方 CLI，不使用真实 API 密钥、不产生模型费用。覆盖受限容器的纯对话启动、历史恢复、无工具执行及取消、首次安装、注册开关、管理员权限、成员对话/图片/文件/记忆隔离、会话撤销、重启恢复、旧版迁移，以及达到会话回复次数上限后的压缩续接、失败、超时和停止。Linux 上安装 bubblewrap 后，还会实际启动沙箱检查其他账号数据是否不可见；宿主机禁用用户命名空间时，该项检查会标记为跳过，部署前需在目标服务器验证。

发布供网页一键更新的版本时，必须使用与 `deploy/release.pub` 匹配的既有私钥签名，私钥保存在仓库外。完成测试、提交代码并构建后运行：

```bash
python3 deploy/release.py --signing-key /安全位置/原发布私钥 --out /tmp/hoshicodex-release
```

将生成的 `hoshicodex.zip`、`hoshicodex.zip.sig` 和 `SHA256SUMS` 一同附到正式 GitHub Release。脚本会检查原公钥和归档内容，并验证生成的签名。缺少签名或签名不匹配时，网页不会提供安装入口。
