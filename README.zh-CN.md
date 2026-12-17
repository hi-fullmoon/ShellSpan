# ShellSpan

[English](./README.md) · 简体中文

ShellSpan 是一款面向远程运维的桌面 SSH 客户端，集成终端、文件管理、监控和 AI 助手。

[下载安装](https://github.com/hi-fullmoon/ShellSpan/releases/latest) · [更新日志](./CHANGELOG.md) · [问题反馈](https://github.com/hi-fullmoon/ShellSpan/issues) · [贡献指南](./CONTRIBUTING.md) · [文档索引](./docs/README.md)

## 主要功能

- **终端**：SSH 与本地终端、顶部或左侧标签栏与分屏分组、受管沙箱终端聚合展示、跳板机与端口转发、SSH 断线自动重连与工作目录恢复、可选 WebGL 渲染、原生终端输入与可见命令块、输出导出与会话录制（纯文本、ANSI 与 asciinema v2）、SSH 远程 Vim/Neovim 协作以及快捷键提示浮层
- **文件管理**：本地与远端 SFTP 双栏浏览、前进/后退导航、本地书签与隐藏文件开关、多选拖拽传输、断点续传与传输队列控制（ETA、批量重试/取消、冲突对比）、可视化权限编辑，以及内置文件预览（代码高亮、JSON 格式化、图片、PDF、压缩包筛选与文件内查找）
- **连接管理**：支持卡片与表格视图及自定义列布局与排序持久化、独立分组与标签、快捷复制连接信息、一键同步 `~/.ssh/config` 主机、OpenSSH 自动认证（私钥、SSH Agent、默认密钥与密码回退）、Known Hosts 信任记录，以及基于系统钥匙串的凭据管理
- **运维工具**：本机与远端监控、连接健康检查、日志查看、跨平台系统桌面通知以及 `shellspan://` 深链唤起
- **AI 助手**：结合终端会话执行任务，支持单会话权限隔离（帮我批准、只读规划模式与完全访问权限）、本会话同类放行审批、随时停止与接管输入、自动与手动（`/compact`）上下文压缩、文件检查点与差异回滚、MCP 工具（stdio 与 Streamable HTTP）、自定义 Skills、主机运维记忆与本地项目规则（`AGENTS.md` / `.shellspan/rules/*.md`）、子 Agent 与应用控制工具；提供主机级安全控制，覆盖免配置只读排障、安全运维自动备份撤回、远端受限 Sudo 以及本地与远端沙箱（macOS `nono`、Windows AppContainer 与 SSH Bubblewrap）

## 运行环境

- Windows：Microsoft Edge WebView2 Runtime 133 或更高版本。安装器发现旧版 Runtime 时会尝试更新；安装器配置不能替代安装后版本检查。本地原生终端输入需要微软签名的 PowerShell 7.4+（`< 8.0.0`），缺失时自动回退。
- macOS：支持 Safari 18.2 / WKWebView 18.2 或更高版本的系统 WebKit。应用使用系统 WKWebView，安装其他浏览器不会更新它。
- 浏览器开发与界面验证：Chromium / Edge 133+ 或 Safari 18.2+。

顶部导航使用 `text-box: trim-both text alphabetic` 按字体度量居中，不使用位置偏移。更旧的 WebView 不属于此界面对齐的支持范围。版本依据见 [Chrome 官方说明](https://developer.chrome.com/blog/css-text-box-trim)。

## 产品截图

以下为 macOS 开发版的实际界面，展示连接管理、本机监控、本地终端、项目文件浏览和终端智能体。

### 连接管理

使用分组、标签、收藏以及可定制的卡片或表格视图统一管理已保存的 SSH 连接。

![ShellSpan 连接管理：按分组、标签与认证方式组织的 SSH 连接列表](./docs/screenshots/connections.jpg)

### 工作台

集中查看应用资源趋势、系统容量与连接健康状态。

![ShellSpan 工作台：应用资源趋势、系统概览与连接健康](./docs/screenshots/workbench.jpg)

### 终端

在终端中查看项目提交记录与目录内容；支持本地 Shell 与 SSH 会话。

![ShellSpan 终端：本地 Shell 中的项目提交记录与文件目录](./docs/screenshots/terminal.jpg)

### 文件管理

双栏浏览项目与文档目录；两侧可分别选择本地文件系统或远程 SFTP 连接。

![ShellSpan 文件管理：本地项目与文档目录的双栏浏览](./docs/screenshots/file-manager.jpg)

### AI 助手

在终端中打开 AI 助手，用自然语言描述任务。终端智能体结合当前会话执行命令，并根据实际输出总结结果。

**使用示例：了解当前项目**

进入项目目录，打开终端右上角的 AI 助手，输入：

> 请在当前终端执行只读命令，查看 package.json 的 name、version、scripts 和 dependencies，并列出 src 下的一级目录。然后用三句话总结项目技术栈与启动方式。不要修改文件，不要读取其他配置或凭据。

图中为实际执行结果：左侧显示终端命令与目录列表，右侧整理项目依赖、目录结构和启动命令。

![ShellSpan 终端智能体：执行项目只读检查并总结技术栈与启动方式](./docs/screenshots/ai-assistant.jpg)

## 技术栈

Tauri 2 · Rust · React 19 · TypeScript · Tailwind CSS 4 · xterm.js

## 本地开发

使用 Node.js 24+、[`package.json`](./package.json) 固定的 pnpm 版本、[`rust-toolchain.toml`](./rust-toolchain.toml) 固定的 Rust 工具链，以及 [Tauri 2 所需的系统依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
pnpm install       # 安装依赖
pnpm tauri:dev     # 启动桌面应用
pnpm test          # 运行前端单元测试
pnpm build         # 检查并构建前端
```

在 macOS 上，`pnpm tauri:dev` 默认使用本机的 `Apple Development` 签名身份。详见[开发签名说明](./docs/testing-credential-refresh.md#普通开发程序的只读检查)。

`pnpm tauri:build` 会准备[原生输入资源](./scripts/native-input/README.md)，并按仓库的签名配置生成安装包和自动更新包。正式发行使用[发布流程](./docs/releasing.md)。

在 macOS 本地构建 `.app` 和 `.dmg` 时，安装 Python 3 以构建 Bash。以下命令使用临时签名并关闭更新包生成。

```bash
pnpm tauri:build --bundles app,dmg --config '{"bundle":{"createUpdaterArtifacts":false,"macOS":{"signingIdentity":"-"}}}'
```

正式构建将数据保存在 `~/.shellspan/shellspan-main.db`，开发模式使用 `~/.shellspan-dev/shellspan-main.db`，首次启动和升级时自动初始化或迁移数据库结构。

## 许可证

[MIT](./LICENSE)
