# HoshiCodex

基于 [Codex CLI](https://github.com/openai/codex) 的自托管多用户 Web 工作区。

通过手机或桌面浏览器运行代码任务、查看实时进度、审阅文件改动，并使用 Dot 助手讨论任务与管理提醒。

[快速部署](docs/deployment.md) · [下载最新版](https://github.com/hoshisaki2000-prog/hoshicodex/releases/latest) · [更新记录](https://github.com/hoshisaki2000-prog/hoshicodex/releases)

## 核心功能

| 功能 | 说明 |
| --- | --- |
| 代码任务 | 实时执行步骤、任务排队与中断、文件变更审阅及多智能体协作 |
| 跨端访问 | 适配桌面与手机浏览器，支持添加到主屏幕 |
| 多用户管理 | 对话、附件、工作区和 Dot 记忆按账号保存，管理员统一管理模型与成员 |
| 模型配置 | 支持 Responses 与 Chat Completions，提供推理强度、快速模式与持久任务 |
| Dot 助手 | 任务讨论、提醒与通知，经用户确认后将任务交给 Codex |
| 在线更新 | 发布包签名校验、更新后健康检查与失败自动回退 |

## 开始使用

准备一台使用 systemd 的 Linux 服务器和独立域名。安装脚本面向 Debian 12、Ubuntu 24.04，支持 x86_64 与 ARM64，建议至少 2 GB 内存和 3 GB 可用磁盘。

1. 按照[部署指南](docs/deployment.md)安装服务并启用 HTTPS。
2. 首次访问时创建管理员账号，配置 API 提供商和模型。
3. 创建任务，或开放成员注册后共同使用。

受限容器可使用纯对话兼容模式；完整工具执行需要满足[沙箱运行条件](docs/deployment.md#运行环境与兼容模式)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [部署与初始化](docs/deployment.md) | 环境要求、安装、HTTPS 与反向代理 |
| [使用指南](docs/usage.md) | 模型配置、任务操作、Dot 与账号管理 |
| [更新与备份](docs/maintenance.md) | 在线更新、旧版迁移与数据备份 |
| [故障排查](docs/troubleshooting.md) | 连接、长任务、运行环境与移动端问题 |
| [开发与发布](docs/development.md) | 本地构建、测试与签名发布 |

## 权限与数据

对话、附件和工作区保存在部署服务器，按账号独立管理。管理员的可编辑任务可使用服务器 Root 权限，具体范围见[账号与数据](docs/usage.md#账号与数据)。

HoshiCodex 是基于 OpenAI Codex CLI 构建的第三方项目。
