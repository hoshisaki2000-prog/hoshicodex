# 开发与发布

[返回首页](../README.md)

## 本地开发

使用 Node.js 24 或更新版本：

```bash
npm ci
npm test
npm run build
```

测试使用临时目录、离线 CLI 替身及连接本地模拟接口的官方 CLI，覆盖长任务调用次数、压缩续接、停止、重连、询问进展、Dot 提醒、旧版迁移、签名验证和账号隔离。Linux 上安装 bubblewrap 后，还会实际启动沙箱检查其他账号数据是否可见。宿主机禁用用户命名空间时该项会跳过。

若 CLI 拒绝在 /tmp 创建测试辅助程序，可在 /var/tmp 下使用 mktemp -d 创建当前用户独占的目录，将 TMPDIR 指向该目录后运行 npm test。会话检查点会逐级安全打开目录，因此临时路径的每一级父目录都需要当前用户具有读取和进入权限；仅能进入、不能读取的父目录会导致检查点测试失败。生产沙箱会隔离 /tmp，执行对应回归测试时 Node.js 本体也需位于 /tmp 之外。请选择合适的测试路径，无需放宽现有目录权限。

## 签名发布

发布供网页一键更新的版本时，必须使用与 [`deploy/release.pub`](../deploy/release.pub) 匹配的既有私钥签名，私钥保存在仓库外。完成测试、提交代码并构建后运行：

```bash
python3 deploy/release.py --signing-key /安全位置/原发布私钥 --out /tmp/hoshicodex-release
```

将生成的 `hoshicodex.zip`、`hoshicodex.zip.sig` 和 `SHA256SUMS` 一同附到正式 GitHub Release。脚本会检查原公钥和归档内容，并验证生成的签名。缺少签名或签名不匹配时，网页不会提供安装入口。
