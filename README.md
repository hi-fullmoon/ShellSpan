# ShellSpan

English · [简体中文](./README.zh-CN.md)

ShellSpan is a desktop SSH client for remote system administration, with an integrated terminal, file manager, monitoring tools, and AI assistant.

[Download](https://github.com/hi-fullmoon/ShellSpan/releases/latest) · [Changelog](./CHANGELOG.md) · [Report an issue](https://github.com/hi-fullmoon/ShellSpan/issues) · [Contributing](./CONTRIBUTING.md) · [Documentation](./docs/README.md)

## Features

- **Terminal**: SSH and local terminals, top or left tab bars with split-pane grouping and managed sandbox terminal grouping, jump hosts, port forwarding, automatic SSH reconnect with working directory recovery, optional WebGL rendering, native terminal input with visible command blocks, output export and session recording (plain text, ANSI, and asciinema v2), remote Vim/Neovim buffer collaboration, and shortcut hint overlays
- **File management**: Dual-pane local and remote SFTP browsing, history navigation, local bookmarks, hidden file toggles, multi-select drag-and-drop, resumable transfers with queue controls (ETA, batch retry/cancel) and conflict comparison, visual permission editing, and built-in previews (syntax-highlighted code, JSON formatting, images, PDFs, archives, and in-file search)
- **Connection management**: Saved connections with customizable card/table views and persisted sorting, groups and tags, quick connection info copying, one-click `~/.ssh/config` host sync, OpenSSH auto authentication (private keys, SSH Agent, default keys, and password fallback), Known Hosts trust tracking, and credentials managed through the system keychain
- **Administration tools**: Local and remote monitoring, connection health checks, log viewing, cross-platform desktop notifications, and `shellspan://` deep links
- **AI assistant**: Runs tasks within terminal sessions with per-session permission modes (Approve for me, read-only Plan mode, and Full access), session-scoped approvals, instant stop and input takeover, automatic and manual (`/compact`) context compaction, file checkpoints with diff rollback, MCP tools (stdio and Streamable HTTP), custom Skills, host ops memory and workspace project rules (`AGENTS.md` / `.shellspan/rules/*.md`), subagents, app control tools, and host-level security controls—including read-only diagnostics, safe-ops backup and undo, restricted remote sudo, and local/remote sandboxes (macOS `nono`, Windows AppContainer, and SSH Bubblewrap)

## Runtime requirements

- Windows: Microsoft Edge WebView2 Runtime 133 or later. The installer attempts to update older runtimes; this configuration does not replace checking the installed runtime version. Local native terminal input requires Microsoft-signed PowerShell 7.4+ (`< 8.0.0`) and falls back automatically when unavailable.
- macOS: system WebKit supporting Safari 18.2 / WKWebView 18.2 or later. The app uses system WKWebView; installing another browser does not update it.
- Browser development and UI verification: Chromium / Edge 133+ or Safari 18.2+.

The top navigation uses `text-box: trim-both text alphabetic` to center text using font metrics without positional offsets. Older webviews are outside the supported range for this alignment. See the [official Chrome documentation](https://developer.chrome.com/blog/css-text-box-trim) for browser support.

## Screenshots

These screenshots show the macOS development build, including connection management, local monitoring, a local terminal, project file browsing, and the terminal agent.

### Connections

Manage saved SSH profiles with groups, tags, favorites, and customizable card or table views.

![ShellSpan connections: saved SSH profiles organized by groups, tags, and authentication methods](./docs/screenshots/connections.jpg)

### Workbench

View application resource trends, system capacity, and connection health in one place.

![ShellSpan workbench: application resource trends, system overview, and connection health](./docs/screenshots/workbench.jpg)

### Terminal

View project commit history and directory contents in the terminal, with support for local shells and SSH sessions.

![ShellSpan terminal: project commit history and file listings in a local shell](./docs/screenshots/terminal.jpg)

### File manager

Browse project and document directories side by side. Each pane can independently use the local file system or a remote SFTP connection.

![ShellSpan file manager: dual-pane browsing of local project and document directories](./docs/screenshots/file-manager.jpg)

### AI assistant

Open the AI assistant in the terminal and describe a task in natural language. The terminal agent runs commands in the current session and summarizes the results based on their actual output.

**Example: Explore the current project**

Navigate to the project directory, open the AI assistant in the top-right corner of the terminal, and enter:

> Run read-only commands in the current terminal to inspect the name, version, scripts, and dependencies in package.json, and list the immediate subdirectories under src. Then summarize the project's technology stack and how to start it in three sentences. Do not modify files or read other configuration files or credentials.

The screenshot shows an actual run: terminal commands and directory listings appear on the left, while the assistant summarizes project dependencies, directory structure, and startup commands on the right.

![ShellSpan terminal agent: inspecting the project with read-only commands and summarizing its technology stack and startup instructions](./docs/screenshots/ai-assistant.jpg)

## Technology stack

Tauri 2 · Rust · React 19 · TypeScript · Tailwind CSS 4 · xterm.js

## Local development

Use Node.js 24+, the pnpm version pinned in [`package.json`](./package.json), the Rust toolchain pinned in [`rust-toolchain.toml`](./rust-toolchain.toml), and the [system dependencies required by Tauri 2](https://v2.tauri.app/start/prerequisites/).

```bash
pnpm install       # Install dependencies
pnpm tauri:dev     # Start the desktop application
pnpm test          # Run frontend unit tests
pnpm build         # Type-check and build the frontend
```

On macOS, `pnpm tauri:dev` uses a local `Apple Development` signing identity by default. See [development signing](./docs/testing-credential-refresh.md#普通开发程序的只读检查).

`pnpm tauri:build` prepares [native input resources](./scripts/native-input/README.md) and uses the repository's signing configuration to generate installers and updater artifacts. See the [release workflow](./docs/releasing.md) for published builds.

For local macOS `.app` and `.dmg` builds, install Python 3 for the Bash build. The following command uses ad hoc signing and disables updater artifacts.

```bash
pnpm tauri:build --bundles app,dmg --config '{"bundle":{"createUpdaterArtifacts":false,"macOS":{"signingIdentity":"-"}}}'
```

Release builds store application data in `~/.shellspan/shellspan-main.db`, while development builds use `~/.shellspan-dev/shellspan-main.db` and initialize or migrate the schema automatically on startup.

## License

[MIT](./LICENSE)
