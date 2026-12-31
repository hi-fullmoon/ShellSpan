import { getLocaleMessage, type LocaleKey } from '@/locales';
import type { Platform } from '@/lib/platform';
import { getShortcutKeys, isLeaderShortcutAction } from '@/lib/shortcuts';
import type { Locale, SettingsSection, SettingsTarget, ShortcutAction, ShortcutBindings } from '@/types';

export interface SettingsSearchEntry {
  readonly id: SettingsTarget;
  readonly section: SettingsSection;
  readonly sectionTitleKey: LocaleKey;
  readonly groupTitleKey?: LocaleKey;
  readonly titleKey: LocaleKey;
  readonly descriptionKey?: LocaleKey;
  readonly aliases?: readonly string[];
  readonly platform?: 'macos';
  readonly nativeOnly?: boolean;
  readonly shortcutAction?: ShortcutAction;
}

export interface SettingsSearchResult {
  readonly id: SettingsTarget;
  readonly section: SettingsSection;
  readonly sectionTitle: string;
  readonly groupTitle?: string;
  readonly title: string;
  readonly description?: string;
  readonly shortcutAction?: ShortcutAction;
  readonly score: number;
}

export interface SettingsSearchSectionGroup {
  readonly section: SettingsSection;
  readonly sectionTitle: string;
  readonly items: readonly SettingsSearchResult[];
}

export interface SettingsSearchOutput {
  readonly query: string;
  readonly terms: readonly string[];
  readonly groups: readonly SettingsSearchSectionGroup[];
  readonly flatResults: readonly SettingsSearchResult[];
  readonly countsBySection: Record<SettingsSection, number>;
  readonly totalCount: number;
}

export interface SearchSettingsOptions {
  readonly t: (key: LocaleKey, variables?: Record<string, string | number>) => string;
  readonly platform: Platform;
  readonly shortcuts: ShortcutBindings;
  readonly nativeRuntime?: boolean;
}

export interface HighlightSegment {
  readonly text: string;
  readonly highlighted: boolean;
}

export const SETTINGS_SEARCH_SECTION_ORDER: readonly SettingsSection[] = [
  'general',
  'appearance',
  'notifications',
  'terminal',
  'sftp',
  'ai',
  'usage',
  'network',
  'storage',
  'shortcuts',
  'experimental',
  'feedback',
];

const SHORTCUT_ACTION_ENTRIES: readonly {
  readonly action: ShortcutAction;
  readonly groupTitleKey: LocaleKey;
  readonly titleKey: LocaleKey;
  readonly aliases?: readonly string[];
}[] = [
  { action: 'openWorkbench', groupTitleKey: 'settings.shortcuts.groupApp', titleKey: 'settings.shortcuts.openWorkbench', aliases: ['workbench', 'connections', '工作台', '连接'] },
  { action: 'openTerminal', groupTitleKey: 'settings.shortcuts.groupApp', titleKey: 'settings.shortcuts.openTerminal', aliases: ['terminal', 'ssh', '终端'] },
  { action: 'openSftp', groupTitleKey: 'settings.shortcuts.groupApp', titleKey: 'settings.shortcuts.openSftp', aliases: ['sftp', 'files', '文件'] },
  { action: 'openSettings', groupTitleKey: 'settings.shortcuts.groupApp', titleKey: 'settings.shortcuts.openSettings', aliases: ['settings', 'preferences', '设置', '偏好'] },
  { action: 'openShortcuts', groupTitleKey: 'settings.shortcuts.groupApp', titleKey: 'settings.shortcuts.openShortcuts', aliases: ['shortcuts', 'keybindings', 'hotkeys', '快捷键'] },
  { action: 'openCommandPalette', groupTitleKey: 'settings.shortcuts.groupApp', titleKey: 'settings.shortcuts.openCommandPalette', aliases: ['command palette', 'quick open', '命令面板'] },
  { action: 'toggleAiPanel', groupTitleKey: 'settings.shortcuts.groupAi', titleKey: 'settings.shortcuts.toggleAiPanel', aliases: ['ai', 'assistant', 'sidebar', 'AI 面板'] },
  { action: 'newAiSession', groupTitleKey: 'settings.shortcuts.groupAi', titleKey: 'settings.shortcuts.newAiSession', aliases: ['ai', 'new session', 'new chat', 'conversation', '新建对话', '新建 AI 对话'] },
  { action: 'toggleAgentWorkspace', groupTitleKey: 'settings.shortcuts.groupAi', titleKey: 'settings.shortcuts.toggleAgentWorkspace', aliases: ['agent', 'agent workspace', 'Agent 工作区', 'zen', '专注模式'] },
  { action: 'toggleAgentWorkspaceSidebar', groupTitleKey: 'settings.shortcuts.groupAi', titleKey: 'settings.shortcuts.toggleAgentWorkspaceSidebar', aliases: ['agent', 'sidebar', 'project sidebar', '项目侧栏', '左侧栏', '侧边栏'] },
  { action: 'openAgentWorkspaceLauncher', groupTitleKey: 'settings.shortcuts.groupAi', titleKey: 'settings.shortcuts.openAgentWorkspaceLauncher', aliases: ['agent', 'launcher', 'quick open', 'right pane', '启动器', '右栏'] },
  { action: 'toggleAgentWorkspaceRightPaneMaximized', groupTitleKey: 'settings.shortcuts.groupAi', titleKey: 'settings.shortcuts.toggleAgentWorkspaceRightPaneMaximized', aliases: ['agent', 'maximize', 'restore', 'right pane', '最大化', '还原', '右栏'] },

  { action: 'newTerminalTab', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.newTerminalTab', aliases: ['new tab', '新建终端'] },
  { action: 'closeTerminalTab', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.closeTerminalTab', aliases: ['close tab', '关闭终端'] },
  { action: 'switchTerminalTab', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.switchTerminalTab', aliases: ['switch tab', '切换标签'] },
  { action: 'nextTerminalTab', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.nextTerminalTab', aliases: ['next tab', '下一个标签'] },
  { action: 'previousTerminalTab', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.previousTerminalTab', aliases: ['previous tab', '上一个标签'] },
  { action: 'findTerminal', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.findTerminal', aliases: ['find', 'search', '查找'] },
  { action: 'terminalInlineAi', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalInlineAi', aliases: ['inline ai', 'ai command', '行内 AI', '命令生成'] },
  { action: 'terminalClearScreen', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalClearScreen', aliases: ['clear', '清屏'] },
  { action: 'terminalSendToAi', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalSendToAi', aliases: ['send to ai', '发送到 AI'] },
  { action: 'terminalLeader', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalLeader', aliases: ['leader', 'tmux', 'prefix', '前缀键'] },
  { action: 'terminalFocusLeft', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalFocusLeft', aliases: ['pane', 'focus left', '分屏'] },
  { action: 'terminalFocusDown', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalFocusDown', aliases: ['pane', 'focus down', '分屏'] },
  { action: 'terminalFocusUp', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalFocusUp', aliases: ['pane', 'focus up', '分屏'] },
  { action: 'terminalFocusRight', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalFocusRight', aliases: ['pane', 'focus right', '分屏'] },
  { action: 'terminalSplitRight', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalSplitRight', aliases: ['split', 'vertical', '向右分屏'] },
  { action: 'terminalSplitDown', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalSplitDown', aliases: ['split', 'horizontal', '向下分屏'] },
  { action: 'terminalZoomPane', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalZoomPane', aliases: ['zoom', 'maximize', '放大窗格'] },
  { action: 'terminalEqualizePanes', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalEqualizePanes', aliases: ['equalize', '均分窗格'] },
  { action: 'terminalSwapPane', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalSwapPane', aliases: ['swap', '交换窗格'] },
  { action: 'terminalPreviousCommand', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalPreviousCommand', aliases: ['previous command', '上一条命令'] },
  { action: 'terminalNextCommand', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalNextCommand', aliases: ['next command', '下一条命令'] },
  { action: 'terminalToggleBroadcast', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalToggleBroadcast', aliases: ['broadcast', '同步输入', '广播'] },
  { action: 'terminalScrollToBottom', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalScrollToBottom', aliases: ['scroll bottom', '滚动到底部'] },
  { action: 'terminalClosePane', groupTitleKey: 'settings.shortcuts.groupTerminal', titleKey: 'settings.shortcuts.terminalClosePane', aliases: ['close pane', '关闭窗格'] },

  { action: 'newSftpConnection', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.newSftpConnection', aliases: ['sftp', 'new connection', '新建连接'] },
  { action: 'findSftp', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.findSftp', aliases: ['sftp', 'find', 'search', '查找'] },
  { action: 'closeSftpTab', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.closeSftpTab', aliases: ['sftp', 'close tab'] },
  { action: 'switchSftpTab', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.switchSftpTab', aliases: ['sftp', 'switch tab'] },
  { action: 'nextSftpTab', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.nextSftpTab', aliases: ['sftp', 'next tab'] },
  { action: 'previousSftpTab', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.previousSftpTab', aliases: ['sftp', 'previous tab'] },
  { action: 'sftpRefresh', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.sftpRefresh', aliases: ['sftp', 'refresh', 'reload', '刷新'] },
  { action: 'sftpNewFolder', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.sftpNewFolder', aliases: ['sftp', 'mkdir', 'new folder', '新建文件夹'] },
  { action: 'sftpToggleHiddenFiles', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.sftpToggleHiddenFiles', aliases: ['sftp', 'hidden', 'dotfiles', '隐藏文件'] },
  { action: 'sftpFocusPath', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.sftpFocusPath', aliases: ['sftp', 'path', 'address bar', '路径'] },
  { action: 'sftpParentDirectory', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.sftpParentDirectory', aliases: ['sftp', 'up', 'parent', '上级目录'] },
  { action: 'sftpOpenTerminalHere', groupTitleKey: 'settings.shortcuts.groupSftp', titleKey: 'settings.shortcuts.sftpOpenTerminalHere', aliases: ['sftp', 'terminal here', '在此打开终端'] },
];

export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  // General
  {
    id: 'general-startup-section',
    section: 'general',
    sectionTitleKey: 'settings.general.title',
    groupTitleKey: 'settings.general.appBehavior',
    titleKey: 'settings.general.startupSection',
    descriptionKey: 'settings.general.startupSectionDescription',
    aliases: ['startup', 'default page', 'launch', 'home', '启动', '默认页面'],
  },
  {
    id: 'general-show-agent-workspace',
    section: 'general',
    sectionTitleKey: 'settings.general.title',
    groupTitleKey: 'settings.general.appBehavior',
    titleKey: 'settings.general.showAgentWorkspace',
    descriptionKey: 'settings.general.showAgentWorkspaceDescription',
    aliases: ['agent', 'agent workspace', 'Agent 工作区', 'zen', 'mode', '专注模式', '沉浸'],
  },
  {
    id: 'general-confirm-before-exit',
    section: 'general',
    sectionTitleKey: 'settings.general.title',
    groupTitleKey: 'settings.general.appBehavior',
    titleKey: 'settings.general.confirmBeforeExit',
    descriptionKey: 'settings.general.confirmBeforeExitDescription',
    aliases: ['exit', 'quit', 'close', 'confirm', '退出确认', '关闭提示'],
  },
  {
    id: 'general-restore-workspace',
    section: 'general',
    sectionTitleKey: 'settings.general.title',
    groupTitleKey: 'settings.general.appBehavior',
    titleKey: 'settings.general.restoreWorkspace',
    descriptionKey: 'settings.general.restoreWorkspaceDescription',
    aliases: ['restore', 'workspace', 'session', 'clear workspace', '恢复工作区', '会话'],
  },
  {
    id: 'general-software-update',
    section: 'general',
    sectionTitleKey: 'settings.general.title',
    groupTitleKey: 'settings.general.softwareUpdate',
    titleKey: 'settings.general.update',
    descriptionKey: 'settings.general.checkUpdate',
    aliases: ['update', 'version', 'upgrade', 'release', '更新', '版本', '升级'],
  },
  {
    id: 'general-startup-update-check',
    section: 'general',
    sectionTitleKey: 'settings.general.title',
    groupTitleKey: 'settings.general.softwareUpdate',
    titleKey: 'settings.general.startupUpdateCheck',
    descriptionKey: 'settings.general.startupUpdateCheckDescription',
    aliases: ['auto update', 'startup update', '自动检查更新'],
  },

  // Appearance
  {
    id: 'appearance-theme',
    section: 'appearance',
    sectionTitleKey: 'settings.appearance.title',
    titleKey: 'settings.appearance.theme',
    descriptionKey: 'settings.appearance.themeDescription',
    aliases: ['theme', 'dark', 'light', 'system', 'mode', '主题', '暗黑', '深色', '浅色', '夜间'],
  },
  {
    id: 'appearance-language',
    section: 'appearance',
    sectionTitleKey: 'settings.appearance.title',
    titleKey: 'settings.appearance.language',
    descriptionKey: 'settings.appearance.languageDescription',
    aliases: ['language', 'locale', 'i18n', 'chinese', 'english', '语言', '中文', '英文'],
  },

  // Notifications
  {
    id: 'notifications-enabled',
    section: 'notifications',
    sectionTitleKey: 'settings.notifications.title',
    groupTitleKey: 'settings.notifications.groupDesktop',
    titleKey: 'settings.notifications.enabled',
    descriptionKey: 'settings.notifications.enabledDescription',
    aliases: ['notification', 'desktop notification', 'alert', 'permission', '通知', '桌面通知', '提醒', '权限'],
  },
  {
    id: 'notifications-trigger-policy',
    section: 'notifications',
    sectionTitleKey: 'settings.notifications.title',
    groupTitleKey: 'settings.notifications.groupDesktop',
    titleKey: 'settings.notifications.triggerPolicy',
    descriptionKey: 'settings.notifications.triggerPolicyDescription',
    aliases: ['trigger', 'background', 'unfocused', 'always', '触发时机', '后台'],
  },
  {
    id: 'notifications-ai-approval',
    section: 'notifications',
    sectionTitleKey: 'settings.notifications.title',
    groupTitleKey: 'settings.notifications.groupAiAgent',
    titleKey: 'settings.notifications.ai.approval',
    descriptionKey: 'settings.notifications.ai.approvalDescription',
    aliases: ['ai', 'approval', 'agent', '审批', '批准'],
  },
  {
    id: 'notifications-ai-question',
    section: 'notifications',
    sectionTitleKey: 'settings.notifications.title',
    groupTitleKey: 'settings.notifications.groupAiAgent',
    titleKey: 'settings.notifications.ai.question',
    descriptionKey: 'settings.notifications.ai.questionDescription',
    aliases: ['ai', 'question', 'prompt', '提问', '追问'],
  },
  {
    id: 'notifications-ai-sudo',
    section: 'notifications',
    sectionTitleKey: 'settings.notifications.title',
    groupTitleKey: 'settings.notifications.groupAiAgent',
    titleKey: 'settings.notifications.ai.sudo',
    descriptionKey: 'settings.notifications.ai.sudoDescription',
    aliases: ['ai', 'sudo', 'password', '密码', '提权'],
  },
  {
    id: 'notifications-ai-completed',
    section: 'notifications',
    sectionTitleKey: 'settings.notifications.title',
    groupTitleKey: 'settings.notifications.groupAiAgent',
    titleKey: 'settings.notifications.ai.completed',
    descriptionKey: 'settings.notifications.ai.completedDescription',
    aliases: ['ai', 'completed', 'done', 'finish', '完成'],
  },
  {
    id: 'notifications-ai-failed',
    section: 'notifications',
    sectionTitleKey: 'settings.notifications.title',
    groupTitleKey: 'settings.notifications.groupAiAgent',
    titleKey: 'settings.notifications.ai.failed',
    descriptionKey: 'settings.notifications.ai.failedDescription',
    aliases: ['ai', 'failed', 'error', '失败', '报错'],
  },
  {
    id: 'notifications-terminal-command',
    section: 'notifications',
    sectionTitleKey: 'settings.notifications.title',
    groupTitleKey: 'settings.notifications.groupWorkspace',
    titleKey: 'terminal.commandBlock.notifications',
    descriptionKey: 'terminal.commandBlock.notificationsDescription',
    aliases: ['terminal', 'long running', 'command', 'threshold', '命令完成', '耗时'],
  },
  {
    id: 'notifications-sftp-completion',
    section: 'notifications',
    sectionTitleKey: 'settings.notifications.title',
    groupTitleKey: 'settings.notifications.groupWorkspace',
    titleKey: 'settings.sftp.completionNotification',
    descriptionKey: 'settings.sftp.completionNotificationDescription',
    aliases: ['sftp', 'transfer', 'upload', 'download', '传输完成'],
  },

  // Terminal
  {
    id: 'terminal-font-family',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupAppearance',
    titleKey: 'settings.terminal.fontFamily',
    descriptionKey: 'settings.terminal.fontFamilyDescription',
    aliases: ['font', 'monospace', 'menlo', 'monaco', 'consolas', '字体', '等宽'],
  },
  {
    id: 'terminal-custom-font',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupAppearance',
    titleKey: 'settings.terminal.customFont',
    descriptionKey: 'settings.terminal.customFontDescription',
    aliases: ['custom font', 'jetbrains mono', 'nerd font', 'fira code', '自定义字体'],
  },
  {
    id: 'terminal-color-scheme',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupAppearance',
    titleKey: 'settings.terminal.colorScheme',
    descriptionKey: 'settings.terminal.colorSchemeDescription',
    aliases: ['color', 'palette', 'theme', 'ansi', '配色', '颜色方案'],
  },
  {
    id: 'terminal-minimum-contrast-ratio',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupAppearance',
    titleKey: 'settings.terminal.minimumContrastRatio',
    descriptionKey: 'settings.terminal.minimumContrastRatioDescription',
    aliases: ['contrast', 'wcag', 'readability', '对比度', '可读性'],
  },
  {
    id: 'terminal-font-size',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupAppearance',
    titleKey: 'settings.terminal.fontSize',
    descriptionKey: 'settings.terminal.fontSizeDescription',
    aliases: ['font size', 'px', '字号', '字体大小'],
  },
  {
    id: 'terminal-line-height',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupAppearance',
    titleKey: 'settings.terminal.lineHeight',
    descriptionKey: 'settings.terminal.lineHeightDescription',
    aliases: ['line height', 'spacing', '行高', '行距'],
  },
  {
    id: 'terminal-letter-spacing',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupAppearance',
    titleKey: 'settings.terminal.letterSpacing',
    descriptionKey: 'settings.terminal.letterSpacingDescription',
    aliases: ['letter spacing', 'tracking', '字间距', '字符间距'],
  },
  {
    id: 'terminal-cursor-style',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupAppearance',
    titleKey: 'settings.terminal.cursorStyle',
    descriptionKey: 'settings.terminal.cursorStyleDescription',
    aliases: ['cursor', 'block', 'underline', 'bar', '光标样式'],
  },
  {
    id: 'terminal-cursor-blink',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.cursorBlink',
    descriptionKey: 'settings.terminal.cursorBlinkDescription',
    aliases: ['cursor', 'blink', '光标闪烁'],
  },
  {
    id: 'terminal-copy-on-select',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.copyOnSelect',
    descriptionKey: 'settings.terminal.copyOnSelectDescription',
    aliases: ['copy', 'select', 'clipboard', '选中即复制', '剪贴板'],
  },
  {
    id: 'terminal-mac-option-is-meta',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.macOptionIsMeta',
    descriptionKey: 'settings.terminal.macOptionIsMetaDescription',
    aliases: ['option', 'alt', 'meta', 'macos', 'emacs', 'vim'],
    platform: 'macos',
  },
  {
    id: 'terminal-alt-click-moves-cursor',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.altClickMovesCursor',
    descriptionKey: 'settings.terminal.altClickMovesCursorDescription',
    aliases: ['alt click', 'option click', 'cursor', '点击移动光标'],
  },
  {
    id: 'terminal-webgl-renderer',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.webglRenderer',
    descriptionKey: 'settings.terminal.webglRendererDescription',
    aliases: ['webgl', 'gpu', 'hardware', 'renderer', 'acceleration', '渲染', '硬件加速'],
  },
  {
    id: 'terminal-osc52',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.osc52',
    descriptionKey: 'settings.terminal.osc52Description',
    aliases: ['osc52', 'osc 52', 'clipboard', 'remote copy', 'tmux', 'vim', '剪贴板'],
  },
  {
    id: 'terminal-predictive-echo',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.predictiveEcho',
    descriptionKey: 'settings.terminal.predictiveEchoDescription',
    aliases: ['predictive', 'local echo', 'mosh', 'latency', 'lag', '弱网', '预测', '回显', '延迟'],
  },
  {
    id: 'terminal-trim-trailing-whitespace',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.trimTrailingWhitespace',
    descriptionKey: 'settings.terminal.trimTrailingWhitespaceDescription',
    aliases: ['trim', 'whitespace', 'copy', '行尾空格'],
  },
  {
    id: 'terminal-url-detection',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.urlDetection',
    descriptionKey: 'settings.terminal.urlDetectionDescription',
    aliases: ['url', 'link', 'http', 'clickable', '链接识别'],
  },
  {
    id: 'terminal-bell-style',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.bellStyle',
    descriptionKey: 'settings.terminal.bellStyleDescription',
    aliases: ['bell', 'sound', 'beep', 'mute', '响铃', '提示音'],
  },
  {
    id: 'terminal-scrollback',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupInteraction',
    titleKey: 'settings.terminal.scrollback',
    descriptionKey: 'settings.terminal.scrollbackDescription',
    aliases: ['scrollback', 'buffer', 'history', 'lines', '回滚', '缓冲行'],
  },
  {
    id: 'terminal-multi-line-paste-warning',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupSafety',
    titleKey: 'settings.terminal.multiLinePasteWarning',
    descriptionKey: 'settings.terminal.multiLinePasteWarningDescription',
    aliases: ['paste', 'multiline', 'warning', 'safety', '多行粘贴', '安全提示'],
  },
  {
    id: 'terminal-large-paste-warning',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupSafety',
    titleKey: 'settings.terminal.largePasteWarning',
    descriptionKey: 'settings.terminal.largePasteWarningDescription',
    aliases: ['paste', 'large', 'warning', 'safety', '大文本粘贴'],
  },
  {
    id: 'terminal-title-template',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupSessions',
    titleKey: 'terminal.title.template',
    descriptionKey: 'terminal.title.description',
    aliases: ['title', 'tab title', 'template', 'cwd', 'host', '标签标题', '模板'],
  },
  {
    id: 'terminal-auto-reconnect',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupSessions',
    titleKey: 'settings.terminal.autoReconnect',
    descriptionKey: 'settings.terminal.autoReconnectDescription',
    aliases: ['reconnect', 'disconnect', 'ssh', '自动重连', '断线重连'],
  },
  {
    id: 'terminal-tab-position',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupSessions',
    titleKey: 'settings.terminal.tabPosition',
    descriptionKey: 'settings.terminal.tabPositionDescription',
    aliases: ['tab', 'position', 'top', 'left', 'vertical', 'sidebar', '标签栏位置', '侧边标签'],
  },
  {
    id: 'terminal-hide-single-tab-bar',
    section: 'terminal',
    sectionTitleKey: 'settings.terminal.title',
    groupTitleKey: 'settings.terminal.groupSessions',
    titleKey: 'settings.terminal.hideSingleTabBar',
    descriptionKey: 'settings.terminal.hideSingleTabBarDescription',
    aliases: ['tab bar', 'single tab', 'hide', '隐藏单标签栏'],
  },

  // SFTP
  {
    id: 'sftp-show-hidden-files',
    section: 'sftp',
    sectionTitleKey: 'settings.sftp.title',
    titleKey: 'settings.sftp.showHiddenFiles',
    descriptionKey: 'settings.sftp.showHiddenFilesDescription',
    aliases: ['sftp', 'hidden', 'dotfiles', '隐藏文件'],
  },
  {
    id: 'sftp-conflict-policy',
    section: 'sftp',
    sectionTitleKey: 'settings.sftp.title',
    titleKey: 'settings.sftp.conflictPolicy',
    descriptionKey: 'settings.sftp.conflictPolicyDescription',
    aliases: ['sftp', 'conflict', 'overwrite', 'skip', 'ask', '同名冲突', '覆盖'],
  },
  {
    id: 'sftp-retry-count',
    section: 'sftp',
    sectionTitleKey: 'settings.sftp.title',
    titleKey: 'settings.sftp.retryCount',
    descriptionKey: 'settings.sftp.retryCountDescription',
    aliases: ['sftp', 'retry', 'transfer', '重试次数'],
  },
  {
    id: 'sftp-download-directory',
    section: 'sftp',
    sectionTitleKey: 'settings.sftp.title',
    titleKey: 'settings.sftp.downloadDirectory',
    descriptionKey: 'settings.sftp.downloadDirectoryDescription',
    aliases: ['sftp', 'download', 'folder', 'directory', 'path', '下载目录', '保存路径'],
  },
  {
    id: 'sftp-hide-single-tab-bar',
    section: 'sftp',
    sectionTitleKey: 'settings.sftp.title',
    titleKey: 'settings.sftp.hideSingleTabBar',
    descriptionKey: 'settings.sftp.hideSingleTabBarDescription',
    aliases: ['sftp', 'tab bar', 'single tab', '隐藏单标签栏'],
  },

  // AI
  {
    id: 'ai-providers',
    section: 'ai',
    sectionTitleKey: 'settings.ai.title',
    groupTitleKey: 'settings.ai.providers',
    titleKey: 'settings.ai.providers',
    descriptionKey: 'settings.ai.description',
    aliases: ['ai', 'llm', 'model', 'provider', 'api key', 'openai', 'anthropic', 'claude', 'deepseek', 'ollama', 'kimi', 'qwen', 'glm', 'openrouter', '模型', '服务商', '供应商'],
  },
  {
    id: 'ai-context-lines',
    section: 'ai',
    sectionTitleKey: 'settings.ai.title',
    groupTitleKey: 'settings.ai.providers',
    titleKey: 'settings.ai.contextLines',
    descriptionKey: 'settings.ai.contextHint',
    aliases: ['ai', 'context', 'terminal lines', '上下文行数'],
  },
  {
    id: 'ai-agent-permission',
    section: 'ai',
    sectionTitleKey: 'settings.ai.title',
    groupTitleKey: 'settings.ai.agent.title',
    titleKey: 'settings.ai.agent.defaultPermission',
    descriptionKey: 'settings.ai.agent.defaultPermissionDescription',
    aliases: ['ai', 'agent', 'permission', 'plan', 'full access', 'approve', '默认权限', '审批'],
    nativeOnly: true,
  },
  {
    id: 'ai-agent-busy-preference',
    section: 'ai',
    sectionTitleKey: 'settings.ai.title',
    groupTitleKey: 'settings.ai.agent.title',
    titleKey: 'settings.ai.agent.busyPreference',
    descriptionKey: 'settings.ai.agent.busyPreferenceDescription',
    aliases: ['ai', 'agent', 'queue', 'steer', 'busy', '排队', '插队'],
    nativeOnly: true,
  },
  {
    id: 'ai-agent-sandbox',
    section: 'ai',
    sectionTitleKey: 'settings.ai.title',
    groupTitleKey: 'settings.ai.agent.title',
    titleKey: 'settings.ai.agent.sandbox',
    descriptionKey: 'settings.ai.agent.sandboxNetworkDescription',
    aliases: ['ai', 'agent', 'sandbox', 'docker', 'container', 'allowlist', 'network', '沙箱', '白名单'],
    nativeOnly: true,
  },
  {
    id: 'ai-agent-vim-bridge',
    section: 'ai',
    sectionTitleKey: 'settings.ai.title',
    groupTitleKey: 'settings.ai.agent.title',
    titleKey: 'ai.settings.vimBridgeAutoAttach.title',
    descriptionKey: 'ai.settings.vimBridgeAutoAttach.description',
    aliases: ['ai', 'vim', 'neovim', 'nvim', 'editor', 'bridge'],
    nativeOnly: true,
  },
  {
    id: 'ai-agent-skills',
    section: 'ai',
    sectionTitleKey: 'settings.ai.title',
    groupTitleKey: 'settings.ai.agent.title',
    titleKey: 'settings.ai.skills.title',
    descriptionKey: 'settings.ai.skills.description',
    aliases: ['ai', 'agent', 'skills', 'skill', '技能'],
    nativeOnly: true,
  },
  {
    id: 'ai-records-local-data',
    section: 'ai',
    sectionTitleKey: 'settings.ai.title',
    groupTitleKey: 'settings.ai.records.title',
    titleKey: 'settings.ai.records.localData',
    descriptionKey: 'settings.ai.records.description',
    aliases: ['ai', 'chat', 'history', 'records', 'sessions', '对话记录', '历史'],
  },
  {
    id: 'ai-agent-local-data',
    section: 'ai',
    sectionTitleKey: 'settings.ai.title',
    groupTitleKey: 'settings.ai.records.title',
    titleKey: 'settings.ai.agent.localData',
    descriptionKey: 'settings.ai.agent.localDataDescription',
    aliases: ['ai', 'agent', 'clear', 'archive', 'sessions', '清理会话'],
  },

  // Usage
  {
    id: 'usage-overview',
    section: 'usage',
    sectionTitleKey: 'settings.usage.title',
    titleKey: 'settings.usage.title',
    descriptionKey: 'settings.usage.description',
    aliases: ['token', 'tokens', 'usage', 'stats', 'statistics', 'cache', '用量', '消耗', '统计', '缓存'],
  },
  {
    id: 'usage-calendar',
    section: 'usage',
    sectionTitleKey: 'settings.usage.title',
    titleKey: 'settings.usage.calendar.title',
    descriptionKey: 'settings.usage.calendar.hint',
    aliases: ['calendar', 'heatmap', 'contribution', 'daily', 'streak', '日历', '热力图', '每日', '连续'],
  },
  {
    id: 'usage-breakdown',
    section: 'usage',
    sectionTitleKey: 'settings.usage.title',
    titleKey: 'settings.usage.breakdown.title',
    descriptionKey: 'settings.usage.rank.modelsTitle',
    aliases: ['model', 'models', 'provider', 'breakdown', 'source', 'subagent', 'compaction', '模型分布', '构成', '来源'],
  },

  // Network
  {
    id: 'network-self-check',
    section: 'network',
    sectionTitleKey: 'settings.network.title',
    titleKey: 'settings.network.selfCheck.title',
    descriptionKey: 'settings.network.description',
    aliases: ['network', 'diagnostics', 'self check', 'connectivity', '网络自检', '诊断'],
  },
  {
    id: 'network-environment-egress-ip',
    section: 'network',
    sectionTitleKey: 'settings.network.title',
    groupTitleKey: 'settings.network.environment.title',
    titleKey: 'settings.network.environment.egressIp',
    descriptionKey: 'settings.network.environment.egressIpDescription',
    aliases: ['ip', 'egress', 'public ip', 'outbound', '出口 IP', '公网 IP'],
  },
  {
    id: 'network-environment-proxy',
    section: 'network',
    sectionTitleKey: 'settings.network.title',
    groupTitleKey: 'settings.network.environment.title',
    titleKey: 'settings.network.environment.proxy',
    descriptionKey: 'settings.network.environment.proxyDescription',
    aliases: ['proxy', 'http_proxy', 'https_proxy', 'socks', 'vpn', '代理'],
  },
  {
    id: 'network-environment-interfaces',
    section: 'network',
    sectionTitleKey: 'settings.network.title',
    groupTitleKey: 'settings.network.environment.title',
    titleKey: 'settings.network.environment.interfaces',
    descriptionKey: 'settings.network.environment.interfacesDescription',
    aliases: ['interface', 'nic', 'ipv4', 'ipv6', 'mac', '网卡', '本机 IP'],
  },
  {
    id: 'network-probe',
    section: 'network',
    sectionTitleKey: 'settings.network.title',
    titleKey: 'settings.network.probe.title',
    descriptionKey: 'settings.network.probe.empty',
    aliases: ['probe', 'dns', 'tcp', 'ping', 'http', 'tls', 'traceroute', 'port', '测速', '连通性', '路由追踪'],
  },

  // Storage
  {
    id: 'storage-overview',
    section: 'storage',
    sectionTitleKey: 'settings.storage.title',
    groupTitleKey: 'settings.storage.overviewTitle',
    titleKey: 'settings.storage.summaryLabel',
    descriptionKey: 'settings.storage.description',
    aliases: ['storage', 'disk', 'space', 'data dir', 'clean cache', '存储', '磁盘空间', '数据目录', '清理缓存'],
  },
  {
    id: 'storage-remote-open-cache',
    section: 'storage',
    sectionTitleKey: 'settings.storage.title',
    groupTitleKey: 'settings.storage.cacheGroupTitle',
    titleKey: 'settings.storage.category.remoteOpenCache.title',
    descriptionKey: 'settings.storage.category.remoteOpenCache.description',
    aliases: ['storage', 'cache', 'sftp', 'remote open', '远程打开缓存'],
  },
  {
    id: 'storage-temp-files',
    section: 'storage',
    sectionTitleKey: 'settings.storage.title',
    groupTitleKey: 'settings.storage.cacheGroupTitle',
    titleKey: 'settings.storage.category.tempFiles.title',
    descriptionKey: 'settings.storage.category.tempFiles.description',
    aliases: ['storage', 'temp', 'tmp', '临时文件'],
  },
  {
    id: 'storage-logs',
    section: 'storage',
    sectionTitleKey: 'settings.storage.title',
    groupTitleKey: 'settings.storage.cacheGroupTitle',
    titleKey: 'settings.storage.category.logs.title',
    descriptionKey: 'settings.storage.category.logs.description',
    aliases: ['storage', 'logs', 'clear logs', '日志'],
  },
  {
    id: 'storage-agent-runtime-cache',
    section: 'storage',
    sectionTitleKey: 'settings.storage.title',
    groupTitleKey: 'settings.storage.cacheGroupTitle',
    titleKey: 'settings.storage.category.agentRuntimeCache.title',
    descriptionKey: 'settings.storage.category.agentRuntimeCache.description',
    aliases: ['storage', 'agent', 'runtime', 'cache', '运行缓存'],
  },
  {
    id: 'storage-sandbox-workspaces',
    section: 'storage',
    sectionTitleKey: 'settings.storage.title',
    groupTitleKey: 'settings.storage.cacheGroupTitle',
    titleKey: 'settings.storage.category.sandboxWorkspaces.title',
    descriptionKey: 'settings.storage.category.sandboxWorkspaces.description',
    aliases: ['storage', 'sandbox', 'workspace', '沙箱工作区'],
    nativeOnly: true,
  },
  {
    id: 'storage-ai-sessions',
    section: 'storage',
    sectionTitleKey: 'settings.storage.title',
    groupTitleKey: 'settings.storage.historyGroupTitle',
    titleKey: 'settings.storage.aiSessions.title',
    descriptionKey: 'settings.storage.aiSessions.description',
    aliases: ['storage', 'ai', 'sessions', 'records', 'AI 会话记录'],
  },
  {
    id: 'storage-workspace-state',
    section: 'storage',
    sectionTitleKey: 'settings.storage.title',
    groupTitleKey: 'settings.storage.historyGroupTitle',
    titleKey: 'settings.storage.workspaceState.title',
    descriptionKey: 'settings.storage.workspaceState.description',
    aliases: ['storage', 'workspace', 'reset', '工作区状态'],
  },
  {
    id: 'storage-database-maintenance',
    section: 'storage',
    sectionTitleKey: 'settings.storage.title',
    groupTitleKey: 'settings.storage.historyGroupTitle',
    titleKey: 'settings.storage.databaseMaintenance.title',
    descriptionKey: 'settings.storage.databaseMaintenance.description',
    aliases: ['storage', 'database', 'sqlite', 'vacuum', 'compact', '数据库维护', '压缩'],
  },

  // Shortcuts
  {
    id: 'shortcuts-hold-hints',
    section: 'shortcuts',
    sectionTitleKey: 'settings.shortcuts.title',
    groupTitleKey: 'settings.shortcuts.groupHints',
    titleKey: 'settings.shortcuts.holdHints',
    descriptionKey: 'settings.shortcuts.holdHintsDescription',
    aliases: ['shortcuts', 'hints', 'overlay', 'hold', '长按提示', '快捷键提示'],
  },
  ...SHORTCUT_ACTION_ENTRIES.map((item): SettingsSearchEntry => ({
    id: `shortcut-${item.action}`,
    section: 'shortcuts',
    sectionTitleKey: 'settings.shortcuts.title',
    groupTitleKey: item.groupTitleKey,
    titleKey: item.titleKey,
    aliases: ['shortcut', 'hotkey', 'keybinding', '快捷键', ...(item.aliases ?? [])],
    shortcutAction: item.action,
  })),

  // Experimental / Desktop pets (Petdex)
  {
    id: 'experimental-petdex-enabled',
    section: 'experimental',
    sectionTitleKey: 'settings.experimental.title',
    groupTitleKey: 'settings.experimental.group.integration',
    titleKey: 'settings.experimental.petdex.title',
    descriptionKey: 'settings.experimental.petdex.description',
    aliases: ['petdex', 'pet', 'desktop pet', 'integration', '桌宠', '桌面宠物'],
  },
  {
    id: 'experimental-petdex-tasks',
    section: 'experimental',
    sectionTitleKey: 'settings.experimental.title',
    groupTitleKey: 'settings.experimental.group.tasks',
    titleKey: 'settings.experimental.group.tasks',
    descriptionKey: 'settings.experimental.petdex.categoriesDescription',
    aliases: ['petdex', 'tasks', 'ssh', 'sftp', 'ai', '任务提醒'],
  },
  {
    id: 'experimental-petdex-messages',
    section: 'experimental',
    sectionTitleKey: 'settings.experimental.title',
    groupTitleKey: 'settings.experimental.petdex.messages.title',
    titleKey: 'settings.experimental.petdex.messages.enabled',
    descriptionKey: 'settings.experimental.petdex.messages.description',
    aliases: ['petdex', 'messages', 'bubble', '桌宠消息'],
  },
  {
    id: 'experimental-petdex-message-details',
    section: 'experimental',
    sectionTitleKey: 'settings.experimental.title',
    groupTitleKey: 'settings.experimental.petdex.messages.title',
    titleKey: 'settings.experimental.petdex.messages.details',
    descriptionKey: 'settings.experimental.petdex.messages.risk',
    aliases: ['petdex', 'details', 'privacy', '详细内容'],
  },
  {
    id: 'experimental-petdex-diagnostics',
    section: 'experimental',
    sectionTitleKey: 'settings.experimental.title',
    titleKey: 'settings.experimental.petdex.details',
    descriptionKey: 'settings.experimental.petdex.status',
    aliases: ['petdex', 'diagnostics', 'health', 'status', '连接诊断'],
  },

  // Feedback
  {
    id: 'feedback-report',
    section: 'feedback',
    sectionTitleKey: 'settings.feedback.title',
    titleKey: 'settings.feedback.reportTitle',
    descriptionKey: 'settings.feedback.privacy',
    aliases: ['feedback', 'bug', 'issue', 'github', 'report', 'support', '反馈', '问题', '建议'],
  },
];

const BILINGUAL_LOCALES: readonly Locale[] = ['zh-CN', 'en-US'];

function collectAlternateStrings(key: LocaleKey | undefined, currentValue: string | undefined): string[] {
  if (!key) return [];
  const results: string[] = [];
  const currentNormalized = currentValue?.toLocaleLowerCase();
  for (const locale of BILINGUAL_LOCALES) {
    const raw = getLocaleMessage(locale, key);
    if (!raw) continue;
    const normalized = raw.toLocaleLowerCase();
    if (normalized !== currentNormalized && !results.includes(normalized)) {
      results.push(normalized);
    }
  }
  return results;
}

function collectShortcutTokens(
  action: ShortcutAction,
  shortcuts: ShortcutBindings,
  platform: Platform,
): string[] {
  const binding = shortcuts[action] ?? '';
  if (!binding) return [];
  const tokens: string[] = [];
  const push = (value: string) => {
    const normalized = value.trim().toLocaleLowerCase();
    if (normalized && !tokens.includes(normalized)) {
      tokens.push(normalized);
    }
  };
  const keys = getShortcutKeys(binding, platform);
  push(binding);
  push(binding.replace(/mod/gi, platform === 'macos' ? 'cmd' : 'ctrl'));
  push(keys.join('+'));
  push(keys.join(' '));
  push(keys.join(''));
  if (isLeaderShortcutAction(action)) {
    const leaderBinding = shortcuts.terminalLeader ?? '';
    if (leaderBinding) {
      const leaderKeys = getShortcutKeys(leaderBinding, platform);
      push(`${leaderKeys.join('+')} ${keys.join('+')}`);
      push(`${leaderKeys.join('')} ${keys.join('')}`);
    }
  }
  return tokens;
}

function createZeroCounts(): Record<SettingsSection, number> {
  return {
    general: 0,
    appearance: 0,
    notifications: 0,
    terminal: 0,
    sftp: 0,
    ai: 0,
    usage: 0,
    network: 0,
    storage: 0,
    shortcuts: 0,
    experimental: 0,
    feedback: 0,
  };
}

export function searchSettings(
  query: string,
  { t, platform, shortcuts, nativeRuntime = true }: SearchSettingsOptions,
): SettingsSearchOutput {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const terms = normalizedQuery.split(/\s+/).filter(Boolean);
  const countsBySection = createZeroCounts();

  if (terms.length === 0) {
    return {
      query,
      terms,
      groups: [],
      flatResults: [],
      countsBySection,
      totalCount: 0,
    };
  }

  const matchedBySection = new Map<SettingsSection, { sectionTitle: string; bestScore: number; items: Array<SettingsSearchResult & { order: number }> }>();

  SETTINGS_SEARCH_ENTRIES.forEach((entry, order) => {
    if (entry.platform && entry.platform !== platform) return;
    if (entry.nativeOnly && !nativeRuntime) return;

    const title = t(entry.titleKey);
    const description = entry.descriptionKey ? t(entry.descriptionKey) : undefined;
    const sectionTitle = t(entry.sectionTitleKey);
    const groupTitle = entry.groupTitleKey ? t(entry.groupTitleKey) : undefined;

    const titleLower = title.toLocaleLowerCase();
    const descriptionLower = description?.toLocaleLowerCase() ?? '';
    const sectionLower = sectionTitle.toLocaleLowerCase();
    const groupLower = groupTitle?.toLocaleLowerCase() ?? '';

    const altTitles = collectAlternateStrings(entry.titleKey, title);
    const altDescriptions = collectAlternateStrings(entry.descriptionKey, description);
    const altMeta = [
      ...collectAlternateStrings(entry.sectionTitleKey, sectionTitle),
      ...collectAlternateStrings(entry.groupTitleKey, groupTitle),
    ];
    const aliases = (entry.aliases ?? []).map((alias) => alias.toLocaleLowerCase());
    const shortcutTokens = entry.shortcutAction
      ? collectShortcutTokens(entry.shortcutAction, shortcuts, platform)
      : [];

    let score = 0;

    for (const term of terms) {
      let termScore = 0;
      if (titleLower === term) {
        termScore = 50;
      } else if (titleLower.startsWith(term)) {
        termScore = 40;
      } else if (titleLower.includes(term)) {
        termScore = 28;
      } else if (altTitles.some((value) => value.startsWith(term))) {
        termScore = 34;
      } else if (altTitles.some((value) => value.includes(term))) {
        termScore = 24;
      } else if (shortcutTokens.some((value) => value === term || value.includes(term))) {
        termScore = 26;
      } else if (aliases.some((value) => value.startsWith(term))) {
        termScore = 24;
      } else if (aliases.some((value) => value.includes(term))) {
        termScore = 20;
      } else if (descriptionLower.includes(term) || altDescriptions.some((value) => value.includes(term))) {
        termScore = 12;
      } else if (groupLower.includes(term) || sectionLower.includes(term) || altMeta.some((value) => value.includes(term))) {
        termScore = 8;
      }

      if (termScore === 0) return;
      score += termScore;
    }

    if (titleLower === normalizedQuery) {
      score += 120;
    } else if (titleLower.startsWith(normalizedQuery)) {
      score += 90;
    } else if (titleLower.includes(normalizedQuery)) {
      score += 65;
    } else if (altTitles.some((value) => value === normalizedQuery)) {
      score += 100;
    } else if (altTitles.some((value) => value.startsWith(normalizedQuery))) {
      score += 75;
    } else if (altTitles.some((value) => value.includes(normalizedQuery))) {
      score += 50;
    } else if (shortcutTokens.some((value) => value === normalizedQuery)) {
      score += 80;
    } else if (aliases.some((value) => value === normalizedQuery)) {
      score += 70;
    }

    const result: SettingsSearchResult & { order: number } = {
      id: entry.id,
      section: entry.section,
      sectionTitle,
      groupTitle,
      title,
      description,
      shortcutAction: entry.shortcutAction,
      score,
      order,
    };

    countsBySection[entry.section] += 1;
    const existing = matchedBySection.get(entry.section);
    if (existing) {
      existing.items.push(result);
      if (score > existing.bestScore) existing.bestScore = score;
    } else {
      matchedBySection.set(entry.section, {
        sectionTitle,
        bestScore: score,
        items: [result],
      });
    }
  });

  const sectionOrderIndex = new Map(SETTINGS_SEARCH_SECTION_ORDER.map((section, index) => [section, index]));

  const groups: SettingsSearchSectionGroup[] = Array.from(matchedBySection.entries())
    .sort(([sectionA, groupA], [sectionB, groupB]) => {
      if (groupB.bestScore !== groupA.bestScore) return groupB.bestScore - groupA.bestScore;
      return (sectionOrderIndex.get(sectionA) ?? 0) - (sectionOrderIndex.get(sectionB) ?? 0);
    })
    .map(([section, group]) => ({
      section,
      sectionTitle: group.sectionTitle,
      items: group.items
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.order - b.order))
        .map(({ order: _order, ...item }) => item),
    }));

  const flatResults = groups.flatMap((group) => group.items);

  return {
    query,
    terms,
    groups,
    flatResults,
    countsBySection,
    totalCount: flatResults.length,
  };
}

export function splitHighlightSegments(text: string, terms: readonly string[]): HighlightSegment[] {
  if (!text || terms.length === 0) {
    return text ? [{ text, highlighted: false }] : [];
  }

  const lower = text.toLocaleLowerCase();
  const ranges: Array<[number, number]> = [];

  for (const rawTerm of terms) {
    const term = rawTerm.trim().toLocaleLowerCase();
    if (!term) continue;
    let startIndex = 0;
    while (startIndex < lower.length) {
      const found = lower.indexOf(term, startIndex);
      if (found === -1) break;
      ranges.push([found, found + term.length]);
      startIndex = found + term.length;
    }
  }

  if (ranges.length === 0) {
    return [{ text, highlighted: false }];
  }

  ranges.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : b[1] - a[1]));
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && start <= previous[1]) {
      if (end > previous[1]) previous[1] = end;
    } else {
      merged.push([start, end]);
    }
  }

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), highlighted: false });
    }
    segments.push({ text: text.slice(start, end), highlighted: true });
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), highlighted: false });
  }
  return segments;
}
