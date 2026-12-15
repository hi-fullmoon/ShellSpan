import { describe, expect, it } from 'vitest';
import { aiErrorMessage, httpProbeTimeoutKind } from '../error-message';
import zhCN from '@/locales/zh-CN';
import enUS from '@/locales/en-US';
import { initI18n, t } from '@/locales';
import { taskTokenBudgetView } from '@/tests/fixtures/task-token-budget';

it.each(['zh-CN', 'en-US'] as const)('localizes the recorded task budget error and retains its limit in %s', async locale => {
  await initI18n(locale);
  const error = taskTokenBudgetView().error!;
  const original = error.message;
  const summary = aiErrorMessage(original, t);
  expect(summary).toBe(t('ai.error.taskTokenBudgetExceeded', { maximum: 8510 }));
  expect(summary).not.toContain('taskTokenBudgetExceeded:');
  expect(error.message).toBe(original);
  expect(aiErrorMessage(`Error: ${original}; checkpointUnavailable`, t)).toBe(
    `${summary} ${t('ai.error.taskBudgetCheckpointUnavailable')}`,
  );
  expect(aiErrorMessage('taskActiveTimeExceeded: maximum 60000 active ms', t)).toBe(
    t('ai.error.taskActiveTimeExceeded', { seconds: 60 }),
  );
});

it.each([
  ['zh-CN', '子代理令牌预算超出上限，最多允许 80000 个令牌。'],
  ['en-US', 'Subagent token budget exceeds the limit of 80000 tokens.'],
] as const)('localizes the subagent budget and preserves its limit in %s', async (locale, expected) => {
  await initI18n(locale);
  expect(aiErrorMessage('subagentTokenBudgetExceeded: maximum 80000 tokens', t)).toBe(expected);
  expect(aiErrorMessage('Error: subagentTokenBudgetExceeded: maximum 80000 tokens', t)).toBe(expected);
});

it.each([
  ['zh-CN', '本轮执行已达到步骤上限（最多 6 步），已完成的操作和结果已保留。', '本轮执行已达到步骤上限，已完成的操作和结果已保留。'],
  ['en-US', 'This turn reached its step limit of 6 steps. Completed operations and results are preserved.', 'This turn reached its step limit. Completed operations and results are preserved.'],
] as const)('localizes stepLimitExceeded and preserves its limit in %s', async (locale, exactExpected, genericExpected) => {
  await initI18n(locale);
  expect(aiErrorMessage('stepLimitExceeded: maximum 6 Steps per Turn', t)).toBe(exactExpected);
  expect(aiErrorMessage('Error: stepLimitExceeded: maximum 6 Steps per Turn', t)).toBe(exactExpected);
  expect(aiErrorMessage('stepLimitExceeded: custom reason', t)).toBe(genericExpected);
});

describe.each([['zh-CN', zhCN], ['en-US', enUS]] as const)('AI error messages in %s', (_locale, messages) => {
  it.each([
    ['retryable model failure: kind=RateLimited code=HTTP_429', 'ai.error.rateLimited'],
    ['network recovery after model transport failure', 'ai.error.connection'],
    ['providerFailure: status=401 code=HTTP_401', 'ai.error.authentication'],
    ['runtimeFailure: unspecified', 'ai.error.generic'],
    ['runtimeFailure: terminalTargetUnavailable: The frozen remote terminal is disconnected or its identity changed', 'ai.error.terminalTargetUnavailable'],
    ['terminalTargetUnavailable: The frozen remote terminal is disconnected or its identity changed', 'ai.error.terminalTargetUnavailable'],
    ['terminalTargetUnavailable', 'ai.error.terminalTargetUnavailable'],
    ['AGENT_UNSAFE_FILE_ROOT: symlink ancestor', 'ai.error.unsafeFileRoot'],
    ['AGENT_MANAGED_RUNNER_ONLY: select a configured remote operation; ordinary Agent tools are disabled for this managed account', 'ai.error.managedRunnerOnly'],
    ['AGENT_SUDO_UNAVAILABLE: a saved remote SSH profile is required', 'ai.error.sudoUnavailable'],
    ['AGENT_SUDO_POLICY_CHANGED: approve a current configured operation', 'ai.error.sudoPolicyChanged'],
    ['AGENT_SUDO_ROOT_UNSUPPORTED', 'ai.error.sudoRootUnsupported'],
    ['AGENT_REMOTE_PRIVILEGE_DENIED: ordinary remote Agent shell calls and input cannot invoke privilege tools', 'ai.error.remotePrivilegeDenied'],
    ['AGENT_SUDO_POLICY_DENIED: commands and inputs referencing sudoers, sudoers.d, or visudo are denied', 'ai.error.sudoPolicyDenied'],
    ['AGENT_SCRATCH_SCOPE_DENIED: use this session\'s fileScope=scratch target', 'ai.error.scratchScopeDenied'],
    ['SANDBOX_TOOL_UNAVAILABLE: this tool cannot run inside the remote sandbox', 'ai.error.sandboxToolUnavailable'],
    ['SANDBOX_WORKSPACE_MISMATCH: the Agent file root must be within the configured workspace', 'ai.error.sandboxWorkspaceMismatch'],
    ['TERMINAL_HANDOFF_UNAVAILABLE: sandboxed and elevated commands cannot hand off terminal input', 'ai.error.terminalHandoffUnavailable'],
    ['TERMINAL_INPUT_RECOVERY_REQUIRED: terminal input is quarantined', 'ai.error.terminalInputRecoveryRequired'],
    ['TERMINAL_RECONNECT_BUSY: wait for terminal closure to settle', 'ai.error.terminalReconnectBusy'],
    ['EXECUTION_SURFACE_BUSY: wait for the Agent to become idle', 'ai.error.executionSurfaceBusy'],
    ['Invalid update_plan arguments: invalid type: sequence, expected string or map', 'ai.error.invalidPlanArguments'],
    ['AGENT_SANDBOX_DISABLED: enable Agent sandbox in AI Settings', 'ai.error.sandboxDisabled'],
    ['MAC_SANDBOX_PREVIEW_DIRECT_ONLY', 'ai.error.localSandboxDirectRequired'],
    ['MAC_SANDBOX_DIRECT_REQUIRED: select a local Direct Agent session', 'ai.error.localSandboxDirectRequired'],
    ['WINDOWS_SANDBOX_DIRECT_REQUIRED', 'ai.error.localSandboxDirectRequired'],
    ['LOCAL_SANDBOX_OPERATION_UNSUPPORTED', 'ai.error.localSandboxOperationUnsupported'],
    ['LOCAL_SANDBOX_VISIBLE_PTY_UNAVAILABLE: terminal shell integration is disabled', 'ai.error.localSandboxVisiblePtyUnavailable'],
    ['LOCAL_SANDBOX_VISIBLE_PTY_UNSUPPORTED: managed sandbox visible terminal requires macOS', 'ai.error.localSandboxVisiblePtyUnavailable'],
    ['MAC_SANDBOX_PREVIEW_MANAGED_ROOT_REQUIRED', 'ai.error.localSandboxManagedRoot'],
    ['MAC_SANDBOX_MANAGED_ROOT_REQUIRED', 'ai.error.localSandboxManagedRoot'],
    ['WINDOWS_SANDBOX_MANAGED_ROOT_REQUIRED', 'ai.error.localSandboxManagedRoot'],
    ['MAC_SANDBOX_START_FAILED: managed directory locked', 'ai.error.localSandboxStartFailed'],
    ['LOCAL_SANDBOX_UNAVAILABLE: probe failed', 'ai.error.localSandboxUnavailable'],
    ['LOCAL_SANDBOX_LAUNCHER_UNAVAILABLE: missing binary', 'ai.error.localSandboxUnavailable'],
    ['LOCAL_SANDBOX_TERMINAL_REQUIRED: open sandbox terminal', 'ai.error.localSandboxTerminalRequired'],
    ['LOCAL_SANDBOX_POLICY_DRIFT: policy changed', 'ai.error.localSandboxPolicyDrift'],
    ['SANDBOX_SYNC_BUSY: wait for the Agent session to become idle', 'ai.error.sandboxSyncBusy'],
    ['SANDBOX_IMPORT_LIMIT: project exceeds 5000 file limit', 'ai.error.sandboxImportLimit'],
    ['CHECKPOINT_RESTORE_BUSY: session running', 'ai.error.checkpointRestoreBusy'],
    ['CHECKPOINT_NOT_FOUND: expired', 'ai.error.checkpointNotFound'],
    ['CHECKPOINT_CORRUPTED: digest mismatch', 'ai.error.checkpointCorrupted'],
    ['CHECKPOINT_MANUAL_EDIT_CONFLICT: edited manually', 'ai.error.checkpointManualEditConflict'],
    ['CHECKPOINT_TARGET_MISMATCH: target mismatch', 'ai.error.checkpointTargetMismatch'],
    ['SANDBOX_READ_ONLY: read-only SSH sandbox', 'ai.error.sandboxReadOnly'],
    ['TERMINAL_AGENT_CONFLICT: agent-owning-task', 'terminal.occupancy.conflict'],
    ['Error: TERMINAL_AGENT_CONFLICT', 'terminal.occupancy.conflict'],
    ['TERMINAL_CONTEXT_TARGET_MISMATCH', 'ai.error.terminalContextTargetMismatch'],
    ['Error: TERMINAL_CONTEXT_TARGET_MISMATCH', 'ai.error.terminalContextTargetMismatch'],
    ['terminal context does not match the frozen Session target', 'ai.error.terminalContextTargetMismatch'],
    ['TERMINAL_CONTEXT_LIMIT', 'ai.error.terminalContextLimit'],
    ['TERMINAL_CONTEXT_UNSAFE', 'ai.error.terminalContextUnavailable'],
    ['TERMINAL_CONTEXT_SOURCE_INVALID', 'ai.error.terminalContextUnavailable'],
    ['TERMINAL_CLOSE_IN_PROGRESS', 'ai.error.terminalCloseInProgress'],
    ['TERMINAL_ADMISSION_UNAVAILABLE', 'ai.error.terminalAdmissionUnavailable'],
    ['TERMINAL_INTERACTIVE_EDITOR_HANDOFF_REQUIRED: launching interactive `vim` without handoffToUser=true', 'ai.error.interactiveEditorHandoffRequired'],
    ['TERMINAL_INTERACTIVE_EDITOR_UNSUPPORTED: interactive `vim` cannot run in background', 'ai.error.interactiveEditorUnsupported'],
    ['TERMINAL_PAGER_COMMAND_UNSUPPORTED: `git` writes directly to the bound terminal', 'ai.error.pagerCommandUnsupported'],
    ['ephemeralInputUnavailable: no input was executed', 'ai.error.ephemeralInputUnavailable'],
    ['Error: ephemeralInputRecoveryRequired: repeated historical input', 'ai.error.ephemeralInputRecoveryRequired'],
    ['IMAGE_MODEL_UNSUPPORTED: image input is not enabled for this model', 'ai.workspace.images.error.model'],
    ['Error: IMAGE_SOURCE_LIMIT: source is too large', 'ai.workspace.images.error.limit'],
    ['IMAGE_CANCELLED', 'ai.workspace.images.error.cancelled'],
    ['INVALID_MODEL_SELECTION: route-8e7d5ff7-25b5-4526-a8fa-df932c19228c/k3', 'ai.error.invalidModelSelection'],
    ['INVALID_MODEL_SELECTION: stale route revision 1', 'ai.error.invalidModelSelection'],
    ['Error: INVALID_MODEL_SELECTION: no default route', 'ai.error.invalidModelSelection'],
    ['Target loopback HTTP request exceeded its total deadline; target loopback SSH transport exceeded its total deadline', 'ai.workspace.tool.httpProbe.timeout'],
    ['Target loopback HTTP request exceeded its total deadline', 'ai.workspace.tool.httpProbe.timeout'],
    ['target loopback SSH setup exceeded its total deadline', 'ai.workspace.tool.httpProbe.timeout'],
    ['Loopback HTTP probe timed out', 'ai.workspace.tool.httpProbe.timeout'],
  ] as const)('translates %s', (message, key) => {
    expect(aiErrorMessage(message, key => messages[key])).toBe(messages[key]);
  });

  it.each(['Unknown provider response', 'IMAGE_NEW_ERROR: diagnostics', 'INVALID_MODEL_SELECTION_OTHER: diagnostics', 'native policy rejects unscoped command network egress', '请检查模型配置。'])('preserves unrecognized messages: %s', message => {
    expect(aiErrorMessage(message, key => messages[key])).toBe(message);
  });
});

it('distinguishes a probe transport timeout from HTTP and unrelated failures', () => {
  expect(httpProbeTimeoutKind('Error: target loopback SSH setup exceeded its total deadline')).toBe('ssh');
  expect(httpProbeTimeoutKind('Target loopback HTTP request exceeded its total deadline')).toBe('http');
  expect(httpProbeTimeoutKind('probe_http exceeded its total deadline')).toBe('http');
  expect(httpProbeTimeoutKind('SSH authentication failed')).toBeNull();
  expect(httpProbeTimeoutKind('Target loopback HTTP request failed: connection reset')).toBeNull();
});
