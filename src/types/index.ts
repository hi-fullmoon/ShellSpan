export type ThemeMode = 'light' | 'dark' | 'system';
export type Locale = 'zh-CN' | 'en-US';
export type AppSection = 'workbench' | 'terminal' | 'sftp';
export type TerminalFontFamily = 'system' | 'menlo' | 'monaco' | 'consolas' | 'courierNew';
export type TerminalCursorStyle = 'block' | 'underline' | 'bar';
export const TERMINAL_COLOR_SCHEME_IDS = [
  'app',
  'oneDark',
  'solarizedDark',
  'dracula',
  'nord',
  'gruvboxDark',
  'tokyoNight',
  'catppuccinMocha',
  'light',
] as const;
export type TerminalColorScheme = (typeof TERMINAL_COLOR_SCHEME_IDS)[number];
export type TerminalBellStyle = 'none' | 'sound';
export type TerminalOsc52Policy = 'writeOnly' | 'disabled';
export type TerminalTabPosition = 'top' | 'left';
export type SftpConflictPolicy = 'ask' | 'overwrite' | 'skip';
export type WorkbenchTab = 'connections' | 'portForwards' | 'knownHosts' | 'keychain' | 'monitor' | 'logs';
export type SettingsSection = 'appearance' | 'general' | 'notifications' | 'terminal' | 'sftp' | 'ai' | 'usage' | 'network' | 'storage' | 'shortcuts' | 'experimental' | 'feedback';
export type SettingsStaticTarget =
  | 'general-startup-section'
  | 'general-show-agent-workspace'
  | 'general-confirm-before-exit'
  | 'general-restore-workspace'
  | 'general-software-update'
  | 'general-startup-update-check'
  | 'appearance-theme'
  | 'appearance-language'
  | 'notifications-enabled'
  | 'notifications-trigger-policy'
  | 'notifications-ai-approval'
  | 'notifications-ai-question'
  | 'notifications-ai-sudo'
  | 'notifications-ai-completed'
  | 'notifications-ai-failed'
  | 'notifications-terminal-command'
  | 'notifications-sftp-completion'
  | 'terminal-font-family'
  | 'terminal-custom-font'
  | 'terminal-color-scheme'
  | 'terminal-minimum-contrast-ratio'
  | 'terminal-font-size'
  | 'terminal-line-height'
  | 'terminal-letter-spacing'
  | 'terminal-cursor-style'
  | 'terminal-cursor-blink'
  | 'terminal-copy-on-select'
  | 'terminal-mac-option-is-meta'
  | 'terminal-alt-click-moves-cursor'
  | 'terminal-webgl-renderer'
  | 'terminal-osc52'
  | 'terminal-predictive-echo'
  | 'terminal-trim-trailing-whitespace'
  | 'terminal-url-detection'
  | 'terminal-bell-style'
  | 'terminal-scrollback'
  | 'terminal-multi-line-paste-warning'
  | 'terminal-large-paste-warning'
  | 'terminal-title-template'
  | 'terminal-auto-reconnect'
  | 'terminal-tab-position'
  | 'terminal-hide-single-tab-bar'
  | 'sftp-show-hidden-files'
  | 'sftp-conflict-policy'
  | 'sftp-retry-count'
  | 'sftp-download-directory'
  | 'sftp-hide-single-tab-bar'
  | 'ai-providers'
  | 'ai-context-lines'
  | 'ai-agent-permission'
  | 'ai-agent-busy-preference'
  | 'ai-agent-sandbox'
  | 'ai-agent-vim-bridge'
  | 'ai-agent-skills'
  | 'ai-records-local-data'
  | 'ai-agent-local-data'
  | 'usage-overview'
  | 'usage-calendar'
  | 'usage-breakdown'
  | 'network-self-check'
  | 'network-environment-egress-ip'
  | 'network-environment-proxy'
  | 'network-environment-interfaces'
  | 'network-probe'
  | 'storage-overview'
  | 'storage-remote-open-cache'
  | 'storage-temp-files'
  | 'storage-logs'
  | 'storage-agent-runtime-cache'
  | 'storage-sandbox-workspaces'
  | 'storage-ai-sessions'
  | 'storage-workspace-state'
  | 'storage-database-maintenance'
  | 'shortcuts-hold-hints'
  | 'experimental-petdex-enabled'
  | 'experimental-petdex-tasks'
  | 'experimental-petdex-messages'
  | 'experimental-petdex-message-details'
  | 'experimental-petdex-diagnostics'
  | 'feedback-report';
export type SettingsTarget = SettingsStaticTarget | `shortcut-${ShortcutAction}`;
export type NotificationTriggerPolicy = 'whenUnfocusedOrHidden' | 'whenWindowUnfocused' | 'always';
export type DesktopNotificationPermission = 'granted' | 'denied' | 'prompt' | 'unknown';
export type DesktopNotificationUrgency = 'normal' | 'critical';
export type DesktopNotificationTarget =
  | {
      readonly type: 'agentSession';
      readonly agentSessionId: string;
      readonly rootSessionId?: string;
      readonly terminalSessionId?: string;
    }
  | { readonly type: 'terminalSession'; readonly terminalSessionId: string }
  | { readonly type: 'section'; readonly section: AppSection }
  | { readonly type: 'settings'; readonly settingsSection: SettingsSection }
  | { readonly type: 'none' };
export interface DesktopNotificationRequest {
  readonly title: string;
  readonly body: string;
  readonly target?: DesktopNotificationTarget;
  readonly urgency?: DesktopNotificationUrgency;
}
export interface DesktopNotificationStatus {
  readonly supported: boolean;
  readonly permission: DesktopNotificationPermission;
  readonly canRequestPermission: boolean;
  readonly canOpenSystemSettings: boolean;
  readonly platform: 'macos' | 'windows' | 'linux';
}
export interface DesktopNotificationClickedEvent {
  readonly target: DesktopNotificationTarget;
}
export type PetdexConnectionStatus =
  | 'disabled'
  | 'checking'
  | 'notDetected'
  | 'connected'
  | 'unreachable'
  | 'unauthorized'
  | 'rejected'
  | 'tokenUnreadable'
  | 'tokenInvalid'
  | 'connectionError';
export type PetdexAction = 'idle' | 'waiting' | 'waving' | 'running' | 'jumping' | 'failed';
export interface PetdexCategories { ssh: boolean; sftp: boolean; ai: boolean }
export type PetdexErrorReason = 'tokenMissing' | 'tokenUnreadable' | 'tokenInvalid'
  | 'transport' | 'unauthorized' | 'rejected';
export interface PetdexDiagnostic {
  revision: number;
  status: PetdexConnectionStatus;
  errorReason: PetdexErrorReason | null;
  targetAction: PetdexAction | null;
  /** Unix milliseconds of HTTP success, not confirmation of visible animation. */
  lastSuccessAt: number | null;
}
export type PetdexPreviewOutcome = 'requested' | 'overridden' | 'failed' | 'disabled';
export type PetdexHealth = 'reachable' | 'unavailable' | 'disabled';
export interface PetdexCheckResult { diagnostic: PetdexDiagnostic; health: PetdexHealth }
export interface PetdexTestResult {
  diagnostic: PetdexDiagnostic;
  preview: PetdexPreviewOutcome;
}
export type LogSource = 'frontend' | 'backend';
export type ShortcutAction =
  | 'openWorkbench'
  | 'openTerminal'
  | 'openSftp'
  | 'openSettings'
  | 'openShortcuts'
  | 'openCommandPalette'
  | 'toggleAiPanel'
  | 'newAiSession'
  | 'toggleAgentWorkspace'
  | 'toggleAgentWorkspaceSidebar'
  | 'openAgentWorkspaceLauncher'
  | 'toggleAgentWorkspaceRightPaneMaximized'
  | 'newTerminalTab'
  | 'closeTerminalTab'
  | 'switchTerminalTab'
  | 'nextTerminalTab'
  | 'previousTerminalTab'
  | 'findTerminal'
  | 'terminalInlineAi'
  | 'terminalClearScreen'
  | 'terminalSendToAi'
  | 'newSftpConnection'
  | 'findSftp'
  | 'closeSftpTab'
  | 'switchSftpTab'
  | 'nextSftpTab'
  | 'previousSftpTab'
  | 'sftpRefresh'
  | 'sftpNewFolder'
  | 'sftpToggleHiddenFiles'
  | 'sftpFocusPath'
  | 'sftpParentDirectory'
  | 'sftpOpenTerminalHere'
  | 'terminalLeader'
  | 'terminalFocusLeft'
  | 'terminalFocusDown'
  | 'terminalFocusUp'
  | 'terminalFocusRight'
  | 'terminalSplitRight'
  | 'terminalSplitDown'
  | 'terminalZoomPane'
  | 'terminalEqualizePanes'
  | 'terminalSwapPane'
  | 'terminalPreviousCommand'
  | 'terminalNextCommand'
  | 'terminalToggleBroadcast'
  | 'terminalScrollToBottom'
  | 'terminalClosePane';
export type ShortcutBindings = Record<ShortcutAction, string>;
export type AuthMethod = 'auto' | 'password' | 'key' | 'agent' | 'keyboardInteractive';
export type KeychainKeyKind = 'password' | 'keyFile';
/** Per-profile secrets stored in the OS keychain besides the main password. */
export type ProfileSecretKind = 'passphrase' | 'jump-password' | 'jump-passphrase';
export type RemoteFileKind = 'directory' | 'file' | 'symlink' | 'other';
export type SessionStatus = 'connecting' | 'connected' | 'disconnected' | 'error';
export type ClosedReasonKind =
  | 'local_close'
  | 'controller_dropped'
  | 'remote_exit'
  | 'transport_disconnect'
  | 'error';

export interface KeychainKey {
  id: string;
  label: string;
  kind: KeychainKeyKind;
  privateKey?: string;
  publicKey?: string;
  keyType?: string;
  createdAt: number;
  updatedAt: number;
}

export interface JumpHostConfig {
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  password?: string;
  keychainKeyId?: string;
  privateKeyData?: string;
  passphrase?: string;
}

export type PortForwardKind = 'local' | 'remote' | 'dynamic';
export type PortForwardStartMode = 'manual' | 'auto';
export type PortForwardStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
export type PortForwardErrorCategory =
  | 'portInUse'
  | 'hostKey'
  | 'authentication'
  | 'connection'
  | 'invalidConfiguration'
  | 'other';

export interface PortForwardRule {
  id: string;
  name: string;
  kind: PortForwardKind;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  autoStart: boolean;
}

export interface PortForwardRuntime {
  operationId: string;
  profileId: string;
  configId: string;
  name: string;
  kind: PortForwardKind;
  localPort?: number;
  remoteHost?: string;
  remotePort?: number;
  mode: PortForwardStartMode;
  status: PortForwardStatus;
  startedAt?: number;
  stoppedAt?: number;
  bytesSent: number;
  bytesReceived: number;
  transportMode?: SshTransportMode;
  lastError?: string;
  errorCategory?: PortForwardErrorCategory;
}

export interface ProfileSyncSource {
  kind: 'sshConfig';
  alias: string;
  identityFiles?: string[];
}

export type SshTransportMode = 'builtin' | 'systemOpenSsh';

export interface SystemOpenSshStatus {
  available: boolean;
  binaryPath?: string;
  version?: string;
  supportsControlMaster: boolean;
}

export type RemoteHelperMode = 'off' | 'enabled';

export type RemoteHelperState =
  | 'disabled'
  | 'notInstalled'
  | 'deploying'
  | 'ready'
  | 'unsupported'
  | 'error';

export interface RemoteHelperStatus {
  state: RemoteHelperState;
  protocolVersion: number;
  version?: string;
  arch?: string;
  remotePath?: string;
  sha256?: string;
  capabilities: string[];
  message?: string;
}

export interface RemoteHelperListenPort {
  port: number;
  bindAddr: string;
  protocol: string;
  pid?: number;
  processName?: string;
}

export interface RemoteHelperPortsEvent {
  connectionKey: string;
  host: string;
  opensshAlias?: string;
  port: number;
  username: string;
  ports: RemoteHelperListenPort[];
}

export interface OpenSshConfigJumpHost {
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
}

export interface OpenSshConfigHost {
  alias: string;
  host: string;
  port: number;
  username: string;
  identityFiles?: string[];
  jumpHost?: OpenSshConfigJumpHost;
  warnings?: string[];
  recommendedTransport?: SshTransportMode;
  compatibilityReasons?: string[];
}

export interface OpenSshConfigSnapshot {
  found: boolean;
  defaultUsername?: string;
  hosts: OpenSshConfigHost[];
}

export interface ConnectionProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  password?: string;
  keychainKeyId?: string;
  privateKeyData?: string;
  passphrase?: string;
  jumpHost?: JumpHostConfig;
  transportMode?: SshTransportMode;
  opensshAlias?: string;
  remoteHelperMode?: RemoteHelperMode;
  persistentSession?: boolean;
  group?: string;
  tags?: string[];
  favorite?: boolean;
  notes?: string;
  agentNotes?: string;
  portForwards?: PortForwardRule[];
  syncSource?: ProfileSyncSource;
  sandboxMode?: SandboxMode;
  createdAt: number;
  updatedAt: number;
}

export interface SudoOperation {
  id: string;
  label: string;
  command: string;
}

export interface ProfileSudoPolicy {
  profileBinding: string;
  host: string;
  port: number;
  username: string;
  revision: string | null;
  runner: SudoRunner | null;
  operations: SudoOperation[];
  managedByOtherProfile?: string | null;
}

export interface SudoRunner {
  port: number;
  username: string;
  hostKeySha256: string;
}

export interface SessionSummary {
  sessionId: string;
  title: string;
  host: string;
  port: number;
  username: string;
  /** Captured from the successful SSH connection request by the IPC adapter. */
  sshRouteKey?: string;
  /** Ephemeral broker-owned identity; omitted while terminal_broker is off. */
  terminalSessionId?: string;
  /** Generation of the currently attached PTY/ConPTY/SSH PTY transport. */
  terminalGeneration?: number;
  /** Backend-reported transport metadata, available even with the broker off. */
  ptyInfo?: SessionPtyInfo;
}

export type LocalTerminalProfile = 'shellSpanBash';

export interface LocalTerminalOptions {
  defaultShellPath?: string;
  defaultShellKind?: 'powerShell7' | 'windowsPowerShell';
  supportsShellSpanBash: boolean;
}

export interface LocalSandboxPtyBinding {
  readonly agentSessionId: string;
  readonly kind: import('@/types/agent-session').LocalSandboxKind;
  readonly workspaceRoot: string;
  readonly policyDigest: string;
  readonly networkMode: import('@/stores/aiSettingsStore').AgentSandboxNetworkMode;
  readonly allowedDomains?: readonly string[];
}

export interface SessionPtyInfo {
  /** Local Windows startup waits for the renderer's initial resize/ready FIFO. */
  deferredStartup?: boolean;
  transportKind: TerminalBrokerTransportKind;
  inputMode?: TerminalBrokerSessionSnapshot['inputMode'];
  nativeDisplayBinding?: TerminalBrokerSessionSnapshot['nativeDisplayBinding'];
  localProfile?: LocalTerminalProfile;
  /** Managed local sandbox PTY binding when this terminal runs inside an Agent sandbox. */
  sandboxBinding?: LocalSandboxPtyBinding;
  /** Actual local Windows kernel build, absent for SSH and non-Windows PTYs. */
  windowsBuildNumber?: number;
}

export interface SessionCreateRequest {
  nativeInputProtocol?: 'shellspan.native-input';
  initialDirectory?: string;
  operationId?: string;
  /** Frontend-only audit identity; older backends safely ignore this field. */
  profileId?: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  password?: string;
  keychainKeyId?: string;
  privateKeyData?: string;
  passphrase?: string;
  identityFiles?: string[];
  terminalCols: number;
  terminalRows: number;
  jumpHost?: JumpHostConfig;
  transportMode?: SshTransportMode;
  opensshAlias?: string;
  remoteHelperMode?: RemoteHelperMode;
  persistentSession?: boolean;
  persistentSessionName?: string;
  /** Ephemeral predecessor transport used for broker generation rollover. */
  replacesSessionId?: string;
}

export type TerminalBrokerTransportKind = 'localPty' | 'windowsConPty' | 'sshPty';
export type TerminalBrokerIntegrationState =
  | 'initializing'
  | 'ready'
  | 'degraded'
  | 'unavailable'
  | 'invalidated';
export type TerminalBrokerSubscriberStatus = 'active' | 'truncated' | 'gap' | 'closed';

export interface TerminalBrokerSubscriberSnapshot {
  status: TerminalBrokerSubscriberStatus;
  throughOutputSequence: number;
  observedFrames: number;
  observedBytes: number;
}

/** Read-only cooperative evidence. Unknown never proves that input was not submitted. */
export interface TerminalCommandObservation {
  submissionIntentDurable: boolean;
  draftCleared: boolean;
  phase: TerminalCommandPhase;
  mayHaveSubmitted: boolean;
  fullInputConfirmed: boolean;
  leaseGeneration: number;
  sourceRevision: number;
  displaySource?: string;
  safeActions: readonly ('query' | 'requestStop')[];
  agentSessionId: string;
  taskId: string;
  operationId: string;
  commandId: string;
  legacyState: 'submitted' | 'running' | 'cancelRequested' | 'completed' | 'cancelled'
    | 'timedOut' | 'takenOver' | 'uncertain' | 'failed';
  /** Legacy state revision; other observation fields can change at the same revision. */
  legacyRevision: number;
  sourceMayBeEnqueued: boolean;
  executionEvidence: 'unknown' | 'startObserved' | 'endObserved';
  noAutoReplay: true;
}

/** Gate facts only; these flags and command evidence never authorize input. */
export interface TerminalInputObservation {
  snapshotSequence: number;
  commandInputPending: boolean;
  nativeRecoveryRequired: boolean;
  nativeClearPending: boolean;
  commandObservationUnavailable: boolean;
  foregroundHandoffActive?: boolean;
  vimAttached?: boolean;
  vimEditor?: 'vim' | 'neovim';
  credentialPromptActive?: boolean;
  activeCommand?: TerminalCommandObservation;
}

export type TerminalCommandPhase = 'awaitingReady' | 'preparing' | 'typing' | 'inputConfirmed'
  | 'submissionAttempted' | 'running' | 'completed' | 'cancelRequested' | 'cancelled'
  | 'failed' | 'uncertain' | 'recoveryRequired';

export interface TerminalSubmissionIntent {
  version: 1;
  identity: {
    terminalSessionId: string;
    terminalGeneration: number;
    leaseId: string;
    leaseGeneration: number;
    agentSessionId: string;
    taskId: string;
    operationId: string;
    commandId: string;
    sourceRevision: number;
  };
  noAutoReplay: true;
}

export interface TerminalBrokerSessionSnapshot {
  inputMode?: 'native-inline' | 'raw';
  /** Accepted private-channel facts only; never an execution permission. */
  nativePeerProfile?: {
    shell: 'bash' | 'zsh' | 'windowsPowerShell' | 'powerShell7';
    shellVersion?: string;
    editor: 'readline' | 'zle' | 'psReadLine';
    editorVersion?: string;
    editorNumericVersion: number;
    adapterVersion: string;
    verifiedProfileId?: string;
  };
  nativeDisplayBinding?: {
    protocol: 'shellspan.native-input';
    inputMode: 'native-inline';
    oscIdentifier: 1337;
    enterPayload: 'SetUserVar=ShellSpanNativeInput=MQ==';
    exitPayload: 'SetUserVar=ShellSpanNativeInput=MA==';
    /** Backend-verified editor presentation only; never execution authority. */
    unicodeVersion?: '11' | '15-graphemes';
    unicodeScope?: 'session';
    /** Verified editor owns redraw/resize; absent preserves the Bash default. */
    ownedReflowCursorLine?: boolean;
  };
  terminalSessionId: string;
  terminalGeneration: number;
  transportSessionId: string;
  transportKind: TerminalBrokerTransportKind;
  agentPtyOwner?: {
    agentSessionId: string;
    targetId: string;
    sourceTransportSessionId: string;
  };
  geometry: { rows: number; columns: number };
  nextOutputSequence: number;
  nextByteOffset: number;
  integrationState: TerminalBrokerIntegrationState;
  integrationId?: string;
  integrationShell?: 'bash' | 'zsh' | 'windowsPowerShell' | 'powerShell7' | 'unsupported';
  integrationReason?: string;
  integrationEventSequence: number;
  integrationStateRevision: number;
  integrationCapabilities: readonly (
    | 'promptLifecycle'
    | 'commandLifecycle'
    | 'exactCommandLine'
    | 'exitStatus'
    | 'currentDirectory'
    | 'nativeScriptInput'
    | 'nativeJobControl'
  )[];
  promptReady: boolean;
  /** Integration revision of the last confirmed shell prompt or empty native editor. */
  promptReadyRevision?: number;
  currentDirectory?: string;
  activeCommandId?: string;
  /** Absent on older backends; absence and unavailable observations mean unknown. */
  inputObservation?: TerminalInputObservation;
  screenVersion: number;
  lease?: {
    leaseId: string;
    revision: number;
    owner:
      | { kind: 'user'; ownerId: string }
      | {
          kind: 'agent' | 'revoking';
          ownerId: string;
          agentSessionId: string;
          taskId: string;
          operationId: string;
        };
  };
  nextInputSequence: number;
  outputListenerReady: boolean;
  outputPaused: boolean;
  open: boolean;
  closeReason?: 'userClosed' | 'remoteExit' | 'transportDisconnected' | 'replaced' | 'brokerShutdown';
  replayFirstSequence?: number;
  replayFrameCount: number;
  replayByteCount: number;
  captureByteCount: number;
  captureTruncated: boolean;
  subscribers: {
    display: TerminalBrokerSubscriberSnapshot;
    capture: TerminalBrokerSubscriberSnapshot;
    integration: TerminalBrokerSubscriberSnapshot;
    screen: TerminalBrokerSubscriberSnapshot;
  };
}

export interface TerminalBrokerSnapshot {
  rollout: {
    name: 'terminal_broker';
    enabled: boolean;
    defaultEnabled: boolean;
    source: 'default' | 'environment';
    persisted: false;
    mode: 'cooperative';
    rollback: 'disableDependentFlagsThenCloseBrokerGenerations';
  };
  shellIntegrationRollout: TerminalFeatureRolloutDecision & {
    name: 'terminal_shell_integration';
    defaultEnabled: boolean;
  };
  terminalExecuteRollout: TerminalFeatureRolloutDecision & {
    name: 'terminal_execute';
    defaultEnabled: boolean;
  };
  remoteBoundTerminalRollout: TerminalFeatureRolloutDecision & {
    name: 'terminal_remote_bound_terminal';
    defaultEnabled: boolean;
  };
  interactiveToolsRollout: TerminalFeatureRolloutDecision & {
    name: 'terminal_interactive_tools';
    defaultEnabled: boolean;
  };
  remoteInteractiveToolsRollout: TerminalFeatureRolloutDecision & {
    name: 'terminal_remote_interactive_tools';
    defaultEnabled: false;
  };
  counters: {
    integrationReady: number;
    lifecycleMatched: number;
    uncertainty: number;
    timeout: number;
    takeover: number;
    truncation: number;
    backpressure: number;
    transportLatencySamples: number;
    transportLatencyTotalMicros: number;
    transportLatencyMaxMicros: number;
  };
  session?: TerminalBrokerSessionSnapshot;
}

interface TerminalFeatureRolloutDecision {
  enabled: boolean;
  requested: boolean;
  prerequisiteSatisfied: boolean;
  source: 'default' | 'environment';
  persisted: false;
  rollback: string;
}

export interface TerminalIntegrationStateEvent {
  /** Complete read-only command projection; independent of integration-state revision. */
  inputObservation?: TerminalInputObservation;
  sessionId: string;
  terminalSessionId: string;
  terminalGeneration: number;
  integrationStateRevision: number;
  state: TerminalBrokerIntegrationState;
  promptReady: boolean;
  promptReadyRevision?: number;
  currentDirectory?: string;
  shell?: TerminalBrokerSessionSnapshot['integrationShell'];
  reason?: string;
}

export interface TerminalCommandLifecycleEvent {
  sessionId: string;
  terminalSessionId: string;
  terminalGeneration: number;
  commandId: number;
  phase: 'running' | 'completed';
  startedAt: number;
  durationMs?: number;
  exitCode?: number;
  cwd: string;
}

export interface RemoteConnectionRequest {
  /** Frontend-only audit identity; the backend authenticates from the explicit host fields. */
  profileId?: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  password?: string;
  keychainKeyId?: string;
  privateKeyData?: string;
  passphrase?: string;
  identityFiles?: string[];
  jumpHost?: JumpHostConfig;
  transportMode?: SshTransportMode;
  opensshAlias?: string;
  remoteHelperMode?: RemoteHelperMode;
}

export interface PortForwardStartRequest {
  operationId: string;
  profileId: string;
  mode: PortForwardStartMode;
  connection: RemoteConnectionRequest;
  forward: Omit<PortForwardRule, 'autoStart'>;
}

export type ConnectionPreflightStepId =
  | 'dns'
  | 'tcp'
  | 'jumpHostKey'
  | 'jumpAuthentication'
  | 'jumpTunnel'
  | 'hostKey'
  | 'authentication';

export type ConnectionPreflightStepStatus = 'passed' | 'warning' | 'failed' | 'blocked';

export interface ConnectionPreflightStep {
  id: ConnectionPreflightStepId;
  status: ConnectionPreflightStepStatus;
  detail: string;
  host?: string;
  port?: number;
  fingerprint?: string;
  trustable: boolean;
}

export interface ConnectionPreflightResult {
  operationId: string;
  status: 'passed' | 'attention' | 'failed' | 'cancelled';
  checkedAt: number;
  steps: ConnectionPreflightStep[];
}

export interface ConnectionPreflightRequest extends RemoteConnectionRequest {
  operationId: string;
}

export type SandboxMode = 'clientReadOnly' | 'guardedOps' | 'readOnly' | 'workspaceWrite';

export type RemoteSandboxNetworkMode = 'blocked' | 'allowlist';

export interface RemoteSandboxNetworkPolicy {
  mode: RemoteSandboxNetworkMode;
  includeDevRegistries?: boolean;
  customDomains?: string[];
}

export interface SandboxPolicy {
  mode: SandboxMode;
  workspace: string;
  strictL3?: boolean;
  network?: RemoteSandboxNetworkPolicy;
}

export interface ProfileSandbox {
  binding: string;
  policy: SandboxPolicy | null;
  username?: string;
}

export type SandboxStep = 'executorProtocol' | 'linux' | 'bubblewrap' | 'sandboxStart'
  | 'workspaceRead' | 'workspaceWrite' | 'outsideWorkspace' | 'processIsolation'
  | 'networkIsolation' | 'sandboxSftp';

export type SandboxFailureReason =
  | 'rootAccountUnsupported'
  | 'invalidWorkspacePath'
  | 'untrustedDeployDirs'
  | 'workspaceNotDedicatedMount'
  | 'workspaceMountOptionsInvalid'
  | 'outsideWitnessMissing'
  | 'rootfsIncomplete'
  | 'seccompUnavailable'
  | 'userNamespaceUnavailable'
  | 'executorOutdated'
  | 'sandboxLaunchFailed';

export interface SandboxTestResult {
  ssh: ConnectionPreflightResult;
  steps: [SandboxStep, ConnectionPreflightStepStatus][];
  protocolVersion: number | null;
  passed: boolean;
  cancelled: boolean;
  packageMissing: boolean;
  installCommand: string | null;
  failureReason?: SandboxFailureReason | null;
  deployScript?: string | null;
}

export interface SandboxDeployResult {
  succeeded: boolean;
  rootRequired: boolean;
  cancelled: boolean;
  exitCode: number | null;
  output: string;
  report?: SandboxTestResult | null;
}

export interface SandboxStagedDeployScript {
  remotePath: string;
  command: string;
  requiresSudo: boolean;
  fallbackCommand?: string;
}

export interface RemoteFileEntry {
  path: string;
  name: string;
  kind: RemoteFileKind;
  size?: number;
  modifiedAt?: number;
  permissions?: number;
  ownerUid?: number;
  groupGid?: number;
  ownerName?: string;
  groupName?: string;
}

export interface LocalFileEntry {
  path: string;
  name: string;
  kind: RemoteFileKind;
  size?: number;
  modifiedAt?: number;
}

export interface RemoteDirectoryListing {
  path: string;
  parentPath?: string;
  entries: RemoteFileEntry[];
}

export interface LocalDirectoryListing {
  path: string;
  parentPath?: string;
  entries: LocalFileEntry[];
}

export interface KnownHostEntry {
  host: string;
  port: number;
  fingerprint: string;
  keyType: string;
  trustedAt?: number;
}

export interface LogFileInfo {
  name: string;
  size: number;
  modifiedAt: number;
}

export interface LogCursor {
  identity: string;
  offset: number;
  anchor: number[];
  size: number;
  modifiedAt: string | null;
}

export interface LogChunk {
  content: string;
  cursor: LogCursor;
  reset: boolean;
  size: number;
}

export interface HostKeyCheckResult {
  status: 'match' | 'mismatch' | 'notFound' | 'failure';
  fingerprint?: string;
  message?: string;
}

export interface CreateSessionErrorHostKeyUnknown {
  type: 'HostKeyUnknown';
  payload: {
    host: string;
    port: number;
    fingerprint?: string;
  };
}

export interface CreateSessionErrorHostKeyMismatch {
  type: 'HostKeyMismatch';
  payload: {
    host: string;
    port: number;
    fingerprint?: string;
  };
}

export interface CreateSessionErrorOther {
  type: 'Other';
  payload: {
    message: string;
  };
}

export type CreateSessionError =
  | CreateSessionErrorHostKeyUnknown
  | CreateSessionErrorHostKeyMismatch
  | CreateSessionErrorOther;

export interface StatusEvent {
  sessionId: string;
  status: SessionStatus;
  message?: string;
}

export interface ClosedEvent {
  sessionId: string;
  /** Host identity carried by the backend so the disconnect is labeled even if the store record is gone. */
  identity?: {
    title: string;
    host: string;
    port: number;
    username: string;
  };
  reason?: string;
  reasonKind: ClosedReasonKind;
  retryable: boolean;
}

/** A non-local terminal disconnect captured by the monitor for history. */
export interface DisconnectEvent {
  sessionId: string;
  title?: string;
  host?: string;
  port?: number;
  username?: string;
  reasonKind: ClosedReasonKind;
  reason?: string;
  retryable: boolean;
  at: number;
}

export interface SessionErrorEventHostKeyUnknown {
  type: 'HostKeyUnknown';
  payload: {
    sessionId: string;
    host: string;
    port: number;
    fingerprint?: string;
  };
}

export interface SessionErrorEventHostKeyMismatch {
  type: 'HostKeyMismatch';
  payload: {
    sessionId: string;
    host: string;
    port: number;
    fingerprint?: string;
  };
}

export type SessionErrorEvent =
  | SessionErrorEventHostKeyUnknown
  | SessionErrorEventHostKeyMismatch;

export interface RemoteFsErrorHostKeyUnknown {
  type: 'HostKeyUnknown';
  payload: {
    host: string;
    port: number;
    fingerprint?: string;
  };
}

export interface RemoteFsErrorHostKeyMismatch {
  type: 'HostKeyMismatch';
  payload: {
    host: string;
    port: number;
    fingerprint?: string;
  };
}

export interface RemoteFsErrorOther {
  type: 'Other';
  payload: {
    message: string;
  };
}

export type RemoteFsError =
  | RemoteFsErrorHostKeyUnknown
  | RemoteFsErrorHostKeyMismatch
  | RemoteFsErrorOther;

export type TransferProgressPhase = 'transferring' | 'finalizing';

export interface UploadProgressEvent {
  operationId: string;
  currentPath?: string;
  totalBytes: number;
  uploadedBytes: number;
  totalSteps: number;
  completedSteps: number;
  phase?: TransferProgressPhase;
}

export interface DownloadProgressEvent {
  operationId: string;
  currentPath?: string;
  totalBytes: number;
  downloadedBytes: number;
  totalSteps: number;
  completedSteps: number;
  phase?: TransferProgressPhase;
}

export interface DeleteProgressEvent {
  operationId: string;
  currentPath?: string;
  totalSteps: number;
  completedSteps: number;
}

export interface RemoteDirectoryRequest extends RemoteConnectionRequest {
  path?: string;
  requestKey: string;
  requestId: number;
}

export interface RemoteEntryOwnersRequest extends RemoteConnectionRequest {
  requestKey: string;
  requestId: number;
  ownerIds: number[];
  groupIds: number[];
}

export interface RemoteEntryOwners {
  ownerNames: Record<number, string>;
  groupNames: Record<number, string>;
}

export interface CreateRemoteEntryRequest extends RemoteConnectionRequest {
  parentPath: string;
  name: string;
  kind: 'file' | 'directory';
}

export interface RenameRemotePathRequest extends RemoteConnectionRequest {
  path: string;
  newName: string;
}

export interface DeleteRemotePathRequest extends RemoteConnectionRequest {
  paths: string[];
  operationId: string;
}

export interface CopyRemotePathRequest extends RemoteConnectionRequest {
  sourcePath: string;
  destinationDirectory: string;
  operationId: string;
}

export interface OpenRemoteFileRequest extends RemoteConnectionRequest {
  path: string;
  operationId: string;
  applicationId?: string;
}

export interface FileOpenApplication {
  id: string;
  name: string;
  icon?: string;
}

export interface SaveFileDestination {
  path: string;
  replaceExisting: boolean;
  token?: string;
}

export interface ReadRemoteFileRequest extends RemoteConnectionRequest {
  path: string;
  operationId: string;
}

export interface ReadRemoteFileResponse {
  path: string;
  name: string;
  content: string;
  /** Raw binary bytes delivered via Tauri binary IPC (avoids Base64 expansion). */
  contentBytes?: Uint8Array;
  size: number;
  isText: boolean;
  contentEncoding: 'utf8' | 'base64' | 'binary' | 'none';
  truncated: boolean;
}

export type TextLineEnding = 'lf' | 'crlf';

export type FileEditReadOnlyReason =
  | 'too_large'
  | 'binary'
  | 'non_utf8'
  | 'permission_denied';

export interface ReadEditableFileResponse extends ReadRemoteFileResponse {
  editable: boolean;
  largeFileMode: boolean;
  readOnlyReason: FileEditReadOnlyReason | null;
  lineEnding: TextLineEnding;
  hasBom: boolean;
  sha256: string | null;
  modifiedMs: number | null;
}

export interface WriteLocalFileRequest {
  path: string;
  content: string;
  expectedSha256?: string | null;
  force?: boolean;
  lineEnding?: TextLineEnding;
  hasBom?: boolean;
}

export interface WriteRemoteFileRequest extends RemoteConnectionRequest {
  path: string;
  content: string;
  expectedSha256?: string | null;
  expectedSize?: number | null;
  force?: boolean;
  lineEnding?: TextLineEnding;
  hasBom?: boolean;
  operationId: string;
}

export interface WriteFileResponse {
  status: 'saved' | 'conflict';
  path: string;
  size: number;
  sha256: string;
  modifiedMs: number | null;
}

export interface LocalFileStatResponse {
  exists: boolean;
  size: number | null;
  modifiedMs: number | null;
  sha256: string | null;
}

export interface UpdateRemotePermissionsRequest
  extends RemoteConnectionRequest {
  path: string;
  permissions: number;
}

export interface DownloadRemotePathsRequest extends RemoteConnectionRequest {
  remotePaths: string[];
  destinationDirectory: string;
  saveDestination?: SaveFileDestination;
  conflictPolicies: UploadConflictPolicy[];
  operationId: string;
}

export interface UploadLocalPathsRequest extends RemoteConnectionRequest {
  destinationDirectory: string;
  localPaths: string[];
  conflictPolicies: UploadConflictPolicy[];
  operationId: string;
}

export type TransferItemStatus = 'completed' | 'failed' | 'skipped';

export interface TransferItemResult {
  sourcePath: string;
  destinationPath?: string;
  status: TransferItemStatus;
  error?: string;
  warnings?: string[];
}

export interface TransferBatchResult {
  items: TransferItemResult[];
}

export interface CopyLocalPathsRequest {
  sourcePaths: string[];
  destinationDirectory: string;
  conflictPolicies: UploadConflictPolicy[];
  operationId: string;
}

export interface RemoteCopyProgressEvent {
  operationId: string;
  currentPath?: string;
  totalBytes: number;
  copiedBytes: number;
  totalSteps: number;
  completedSteps: number;
  phase?: TransferProgressPhase;
}

export interface CopyRemoteToRemoteRequest {
  sourceConnection: RemoteConnectionRequest;
  destinationConnection: RemoteConnectionRequest;
  sourcePaths: string[];
  destinationDirectory: string;
  conflictPolicies: UploadConflictPolicy[];
  operationId: string;
}

export type UploadConflictPolicy = 'overwrite' | 'replace' | 'skip' | 'fail';

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'no_update'
  | 'update_available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface UpdateVersionInfo {
  latestVersion?: string;
  downloadedVersion?: string;
}

// --- Database row types ---

export interface ProfileRow {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  keychainKeyId?: string;
  jumpHostConfig?: string; // JSON serialized JumpHostConfig
  transportMode?: SshTransportMode;
  opensshAlias?: string;
  remoteHelperMode?: RemoteHelperMode;
  organizationJson?: string; // JSON serialized non-secret organization metadata
  createdAt: number;
  updatedAt: number;
}

export interface SftpBookmarkRow {
  id: string;
  host: string;
  port: number;
  username: string;
  path: string;
  side: 'local' | 'remote';
  label?: string;
  createdAt: number;
}

// --- System health monitor types ---

export type HealthStatus = 'ok' | 'warning' | 'error';

export type AppProcessRole =
  | 'main'
  | 'web_content'
  | 'gpu'
  | 'networking'
  | 'other';

export type AppMemoryMetric = 'footprint' | 'rss';

export interface AppProcessDetail {
  pid: number;
  role: AppProcessRole;
  name?: string;
  rssBytes: number;
  footprintBytes?: number;
  vszBytes: number;
  cpuPercent: number;
  threads?: number;
}

export interface AppProcessInfo {
  pid: number;
  rssBytes: number;
  footprintBytes?: number;
  memoryMetric?: AppMemoryMetric;
  vszBytes: number;
  cpuPercent: number;
  threads?: number;
  uptimeSecs: number;
  mainRssBytes?: number;
  webviewRssBytes?: number;
  mainFootprintBytes?: number;
  webviewFootprintBytes?: number;
  processes?: AppProcessDetail[];
}

export interface SystemInfo {
  totalMemoryBytes: number;
  usedMemoryBytes: number;
  freeMemoryBytes: number;
  memoryUsagePercent: number;
  totalSwapBytes: number;
  usedSwapBytes: number;
  freeSwapBytes: number;
  cpuPercent: number;
}

export interface DiskInfo {
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  usagePercent: number;
  mountPoint: string;
  name?: string;
}

export interface AppInfo {
  version: string;
  platform: string;
  arch: string;
}

export interface SystemHealth {
  app: AppProcessInfo;
  system: SystemInfo;
  disk: DiskInfo;
  appInfo: AppInfo;
}

// --- Explicitly authorized, one-shot remote host health snapshots ---

export type RemoteHealthResultStatus =
  | 'success'
  | 'unauthorized'
  | 'cancelled'
  | 'timedOut'
  | 'unsupported'
  | 'failed';

export interface RemoteHealthSource {
  kind: 'sshReadOnly';
  commandSetVersion: string;
  profileId: string;
  host: string;
  port: number;
  username: string;
}

export interface RemoteSystemInfo {
  osFamily: 'linux' | 'macos';
  osVersion?: string;
  hostname: string;
  kernelVersion: string;
  architecture: string;
  cpuCount: number;
  uptimeSecs: number;
}

export interface RemoteHealthSnapshot {
  system: RemoteSystemInfo;
  cpu: {
    usagePercent: number;
  };
  memory: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usagePercent: number;
  };
  disk: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usagePercent: number;
    mountPoint: string;
  };
  load: {
    oneMinute: number;
    fiveMinutes: number;
    fifteenMinutes: number;
  };
}

export interface RemoteHealthSnapshotRequest {
  operationId: string;
  profileId: string;
  authorized: boolean;
  timeoutMs: number;
  connection: RemoteConnectionRequest;
}

export interface RemoteHealthSnapshotResult {
  operationId: string;
  profileId: string;
  status: RemoteHealthResultStatus;
  checkedAt: number;
  source: RemoteHealthSource;
  snapshot?: RemoteHealthSnapshot;
  error?: string;
}

export type NetworkCheckStatus = 'passed' | 'warning' | 'failed' | 'skipped' | 'cancelled';

export interface LocalNetworkInterface {
  name: string;
  ipv4: string[];
  ipv6: string[];
  mac?: string;
}

export interface DetectedProxyEntry {
  source: string;
  value: string;
}

export interface NetworkEgressIpResult {
  status: NetworkCheckStatus;
  ip?: string;
  latencyMs?: number;
  source?: string;
  error?: string;
}

export interface NetworkEnvironmentResult {
  interfaces: LocalNetworkInterface[];
  proxies: DetectedProxyEntry[];
  egressIp?: NetworkEgressIpResult;
}

export type SelfCheckCategory = 'localDns' | 'updater' | 'aiRoute';

export interface NetworkSelfCheckItem {
  id: string;
  category: SelfCheckCategory;
  label: string;
  target: string;
  status: NetworkCheckStatus;
  latencyMs?: number;
  httpStatus?: number;
  detail: string;
}

export interface NetworkSelfCheckResult {
  items: NetworkSelfCheckItem[];
  cancelled: boolean;
  totalLatencyMs: number;
}

export interface NetworkProbeChecks {
  dns: boolean;
  tcp: boolean;
  ping: boolean;
  http: boolean;
  traceroute: boolean;
}

export interface NetworkProbeRequest {
  operationId: string;
  target: string;
  port?: number;
  checks: NetworkProbeChecks;
  timeoutMs?: number;
}

export interface DnsProbeResult {
  status: NetworkCheckStatus;
  latencyMs: number;
  ipv4: string[];
  ipv6: string[];
  detail: string;
}

export interface TcpProbeResult {
  status: NetworkCheckStatus;
  latencyMs: number;
  endpoint?: string;
  detail: string;
}

export interface PingProbeResult {
  status: NetworkCheckStatus;
  transmitted: number;
  received: number;
  lossPercent: number;
  minMs?: number;
  avgMs?: number;
  maxMs?: number;
  jitterMs?: number;
  detail: string;
}

export interface HttpProbeResult {
  status: NetworkCheckStatus;
  latencyMs: number;
  statusCode?: number;
  isTls: boolean;
  finalUrl: string;
  detail: string;
}

export interface TracerouteHop {
  hop: number;
  address: string;
  rttsMs: Array<number | null>;
}

export interface TracerouteProbeResult {
  status: NetworkCheckStatus;
  latencyMs: number;
  hops: TracerouteHop[];
  detail: string;
}

export interface NetworkProbeResult {
  target: string;
  host: string;
  port: number;
  httpUrl: string;
  cancelled: boolean;
  totalLatencyMs: number;
  dns?: DnsProbeResult;
  tcp?: TcpProbeResult;
  ping?: PingProbeResult;
  http?: HttpProbeResult;
  traceroute?: TracerouteProbeResult;
}
