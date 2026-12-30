import { memo, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode, type RefObject } from 'react';
import { observeElementRect, useVirtualizer, type Rect, type Virtualizer } from '@tanstack/react-virtual';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { applyPatch, diffLines, parsePatch } from 'diff';
import { formatApprovalDetail } from '@/lib/ai/approval-presentation';
import { formatDisplayLocalPath, stripWindowsVerbatimPath } from '@/lib/path-utils';
import {
  getCachedDiffLineHtml,
  highlightDiffLineSync,
  resolveDiffHighlightLanguage,
  scheduleDiffLinesHighlight,
} from '@/lib/ai/diff-highlight';
import {
  ActivityIcon,
  ArrowUpRightIcon,
  NetworkIcon,
  BracesIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronsUpDownIcon,
  ChevronUpIcon,
  CircleDashedIcon,
  CircleHelpIcon,
  Code2Icon,
  CopyIcon,
  FilePenLineIcon,
  FileSearchIcon,
  FileTextIcon,
  GlobeIcon,
  ListTodoIcon,
  LoaderCircleIcon,
  OctagonAlertIcon,
  SearchIcon,
  ServerIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
  SquareTerminalIcon,
  Trash2Icon,
} from 'lucide-react';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { isPreparationValidationFailure, isUnexecutedRejectedTool } from '@/lib/ai/conversation-tool';
import { aiErrorMessage, httpProbeTimeoutKind } from '@/lib/ai/error-message';
import {
  EMPTY_SANDBOX_DOMAINS,
  restartManagedSandboxTerminalIfOpen,
  useSessionSandboxDomainsStore,
} from '@/lib/terminal/sandbox-terminal';
import { invokeAllowSessionSandboxDomain, invokeAppendProfileSandboxDomain } from '@/lib/ipc/tauri';
import { renderTerminalTranscript } from '@/lib/terminal/terminal-output-buffer';
import { cn } from '@/lib/utils';
import type { LocaleKey } from '@/locales';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useToastStore } from '@/stores/toastStore';
import { useLinkedAgentSessionStatus } from '@/hooks/useLinkedAgentSessionStatus';
import {
  dispatchAppAction,
  getAppActionTerminalLinksVersion,
  resolveConnectTerminalTarget,
  subscribeAppActionTerminalLinks,
} from '@/lib/app-actions/registry';
import type { AppUiAction } from '@/types/agent-app-action';
import type { AgentSessionRuntimeStatus } from '@/types/agent-session';
import {
  extractSubagentToolSummary,
  isSubagentDelegationTool,
  subagentToolAction,
} from '@/lib/ai/subagent-lineage';
import { AiContentTitle } from './ai-content-title';
import {
  extractProposeMemoryPayload,
  extractRecallHostHistoryPayload,
  extractRecordHostFactsPayload,
  localizedProposeMemorySummary,
  localizedRecallHostHistorySummary,
  localizedRecordHostFactsSummary,
  ProposeMemoryInlineCard,
  ProposeMemorySurface,
  RecallHostHistorySurface,
  RecordHostFactsSurface,
} from './ai-memory-tool-card';
import { AiNativeCodeFade } from './ai-native-code-fade';
import { AiSubagentContext } from './ai-subagent-context';
import { AiSubagentToolCard } from './ai-subagent-tool-card';
import { subagentRoleLabel } from './ai-subagent-tree';
import { useToolLiveOutput } from './use-tool-live-output';
import {
  AI_CONTENT_CODE_CLASS,
  AI_CONTENT_HEADER_CLASS,
  AI_DISCLOSURE_LEADING_CLASS,
  AI_DISCLOSURE_SEPARATOR_CLASS,
  AI_DISCLOSURE_SUMMARY_CLASS,
  AI_DISCLOSURE_TITLE_CLASS,
  AI_STATE_DOT_CLASS,
  AI_TOOL_ROW_CLASS,
} from './ai-style-classes';

export type AiToolVariant =
  | 'terminal'
  | 'read'
  | 'search'
  | 'web'
  | 'write'
  | 'edit'
  | 'code'
  | 'plan'
  | 'generic';

type ToolNode = AiConversationNodeOf<'tool'>;
type UnknownRecord = Record<string, unknown>;

const DETAIL_LIMIT = 64 * 1024;
const READ_INITIAL_LINE_LIMIT = 200;
const READ_EXPAND_STEP = 200;
const READ_VIRTUALIZE_LINE_THRESHOLD = 200;
const READ_FIXED_LINE_HEIGHT_PX = 22;
const READ_VIRTUAL_OVERSCAN = 12;
const READ_MAX_LINE_DISPLAY_CHARS = 4_096;
const INLINE_DIFF_LIMIT = 32 * 1024;
const INLINE_DIFF_TIMEOUT_MS = 50;
const EMPTY_SUBAGENT_ID_MAP = new Map<string, string>();

function asRecord(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

function firstString(record: UnknownRecord | null, keys: readonly string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

function firstNumber(record: UnknownRecord | null, keys: readonly string[]): number | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

export function formatToolValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function bounded(value: string): string {
  return value.length > DETAIL_LIMIT ? `${value.slice(0, DETAIL_LIMIT)}\n…` : value;
}

function mergeTerminalOutput(base: string, observed: string): string {
  if (!observed) return base;
  if (!base || base === observed) return observed;
  const separator = !base.endsWith('\n') && !observed.startsWith('\n') ? '\n' : '';
  return `${base}${separator}${observed}`;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes < 1024 * 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  return `${(bytes / (1024 * 1024 * 1024 * 1024)).toFixed(1)} TB`;
}

function formatDirectoryEntries(entries: readonly unknown[]): string | null {
  if (entries.length === 0) return '';
  const lines: string[] = [];
  for (const item of entries) {
    if (typeof item === 'string') {
      if (item) lines.push(item);
      continue;
    }
    const entry = asRecord(item);
    const label = firstString(entry, ['name', 'path']);
    if (!label) return null;
    const kind = firstString(entry, ['kind', 'type'])?.toLowerCase();
    lines.push((kind === 'directory' || kind === 'dir') && !label.endsWith('/') ? `${label}/` : label);
  }
  return lines.join('\n');
}

function outputText(node: ToolNode): string {
  const observedOutput = node.backgroundJob?.output ?? '';
  if (node.output === null) return observedOutput;
  if (typeof node.output === 'string') return mergeTerminalOutput(node.output, observedOutput);
  const record = asRecord(node.output);
  const variant = classifyAiTool(node.name, node.nativeName);
  if (record && (node.name === 'probe_http' || node.nativeName === 'probe_http') && typeof record.body === 'string') {
    return mergeTerminalOutput(record.body, observedOutput);
  }
  if (record && (node.name === 'query_logs' || node.nativeName === 'query_logs')) {
    const logs = extractDiagnosticLogsPayload(node);
    if (logs) return mergeTerminalOutput(formatDiagnosticLogsText(logs), observedOutput);
  }
  if (record && variant === 'terminal') {
    if (node.name === 'read_terminal' || node.nativeName === 'read_terminal'
      || node.name === 'wait_terminal' || node.nativeName === 'wait_terminal') {
      const screen = extractTerminalScreenText(record);
      if (screen !== null) return mergeTerminalOutput(screen, observedOutput);
    }
    // Bound terminals have one shared PTY stream. An empty capture is still
    // an output value; it must not fall through to the protocol envelope.
    if (typeof record.combinedOutput === 'string') return mergeTerminalOutput(record.combinedOutput, observedOutput);
    if ((typeof record.stdout === 'string' || typeof record.stderr === 'string')
      && !firstString(record, ['output', 'content', 'text', 'result', 'body', 'data', 'message', 'error'])) {
      const stdout = typeof record.stdout === 'string' ? record.stdout : '';
      const stderr = typeof record.stderr === 'string' ? record.stderr : '';
      const separator = stdout && stderr && !stdout.endsWith('\n') && !stderr.startsWith('\n') ? '\n' : '';
      return mergeTerminalOutput(`${stdout}${separator}${stderr}`, observedOutput);
    }
  }
  if (record && variant === 'read') {
    // Preserve empty/whitespace file content, directory listings, and metadata-only
    // responses instead of falling through to the raw protocol JSON envelope.
    if (typeof record.content === 'string') return mergeTerminalOutput(record.content, observedOutput);
    if ((node.name === 'read_tool_result' || node.nativeName === 'read_tool_result')
      && typeof record.untrustedExcerpt === 'string') {
      return mergeTerminalOutput(record.untrustedExcerpt, observedOutput);
    }
    if (Array.isArray(record.entries)) {
      const formatted = formatDirectoryEntries(record.entries);
      if (formatted !== null) return mergeTerminalOutput(formatted, observedOutput);
    }
    if (record.encoding === 'metadataOnly' || (record.content === null && typeof record.byteLength === 'number')) {
      return observedOutput;
    }
  }
  if (record && variant === 'search' && Array.isArray(record.matches)) {
    const formatted = formatSearchMatchesText(record);
    return mergeTerminalOutput(formatted, observedOutput);
  }
  const direct = firstString(record, [
    'output', 'stdout', 'content', 'text', 'result', 'body', 'data', 'message',
  ]);
  const stderr = firstString(record, ['stderr', 'error']);
  if (direct && stderr && direct !== stderr) return mergeTerminalOutput(`${direct}\n${stderr}`, observedOutput);
  return mergeTerminalOutput(direct ?? stderr ?? formatToolValue(node.output), observedOutput);
}

function classifyAiToolName(name: string): AiToolVariant {
  const normalized = name.toLowerCase().replace(/[.\-]/gu, '_');
  if (/(web_search|web_fetch|http|browser|url)/u.test(normalized)) return 'web';
  if (/(grep|glob|search|find_files|find_text)/u.test(normalized)) return 'search';
  if (/(read|cat|inspect_file|list_directory|list_files)/u.test(normalized)) return 'read';
  if (/(apply_patch|str_replace|edit|patch)/u.test(normalized)) return 'edit';
  if (/(write|create_file|save_file)/u.test(normalized)) return 'write';
  if (/(run_code|python|javascript|typescript|execute_code)/u.test(normalized)) return 'code';
  if (/(terminal|shell|bash|pwsh|command|exec|ssh)/u.test(normalized)) return 'terminal';
  return 'generic';
}

const EXACT_TOOL_VARIANTS: Readonly<Record<string, AiToolVariant>> = {
  apply_patch: 'edit',
  close_vim_editor: 'terminal',
  exec_command: 'terminal',
  insert_vim_text: 'edit',
  inspect_vim_buffer: 'read',
  kill_process: 'terminal',
  list_directory: 'read',
  update_plan: 'plan',
  probe_http: 'web',
  read_file: 'read',
  read_terminal: 'terminal',
  run_terminal_command: 'terminal',
  save_vim_buffer: 'write',
  search_text: 'search',
  terminal_execute: 'terminal',
  wait_process: 'terminal',
  wait_terminal: 'terminal',
  write_file: 'write',
  write_process_input: 'terminal',
  write_stdin: 'terminal',
  write_terminal_input: 'terminal',
};

function normalizedToolName(name: string): string {
  return name.toLowerCase().replace(/[.\-]/gu, '_');
}

export function classifyAiTool(name: string, nativeName?: string | null): AiToolVariant {
  const exactPublicVariant = EXACT_TOOL_VARIANTS[normalizedToolName(name)];
  if (exactPublicVariant) return exactPublicVariant;
  const publicVariant = classifyAiToolName(name);
  if (publicVariant !== 'generic' || !nativeName) return publicVariant;
  return EXACT_TOOL_VARIANTS[normalizedToolName(nativeName)] ?? 'generic';
}

export function toolExecutionDetails(node: ToolNode): UnknownRecord | null {
  if (classifyAiTool(node.name, node.nativeName) !== 'terminal') return null;
  const record = asRecord(node.output);
  if (!record || !['combinedOutput', 'stdout', 'stderr'].some(key => typeof record[key] === 'string')) return null;
  const details = Object.fromEntries(Object.entries(record).filter(([key]) => !['combinedOutput', 'stdout', 'stderr'].includes(key)));
  return Object.keys(details).length ? details : null;
}

function iconFor(variant: AiToolVariant): ComponentType<React.SVGProps<SVGSVGElement>> {
  switch (variant) {
    case 'terminal': return SquareTerminalIcon;
    case 'read': return FileTextIcon;
    case 'search': return SearchIcon;
    case 'web': return GlobeIcon;
    case 'write': return FilePenLineIcon;
    case 'edit': return FileSearchIcon;
    case 'code': return Code2Icon;
    case 'plan': return ListTodoIcon;
    case 'generic': return SparklesIcon;
  }
}

function titleKey(variant: AiToolVariant): LocaleKey {
  return `ai.workspace.tool.title.${variant}` as LocaleKey;
}

function toolInputSummary(node: ToolNode, variant: AiToolVariant): string | undefined {
  const input = asRecord(node.input);
  if (node.name === 'trash_file') return firstString(input, ['path']) ?? node.name;
  if (node.name === 'transfer_file' || node.nativeName === 'transfer_file') {
    return firstString(input, ['destinationPath', 'sourcePath']) ?? undefined;
  }
  if (node.name === 'skill' || node.nativeName === 'skill') return localizedSkillToolSummary(node) ?? undefined;
  if (node.name === 'call_mcp_tool' || node.nativeName === 'call_mcp_tool') return localizedMcpToolSummary(node) ?? undefined;
  if (isDiagnosticTool(node)) {
    const toolName = node.nativeName ?? node.name;
    if (toolName === 'inspect_service' || toolName === 'query_logs') {
      return firstString(input, ['service', 'keyword']) ?? undefined;
    }
    if (toolName === 'diagnose_endpoint') {
      const host = firstString(input, ['host']);
      if (host) {
        return formatEndpointTarget(
          host,
          firstNumber(input, ['port']),
          firstString(input, ['protocol']),
          firstString(input, ['path']),
        );
      }
    }
    if (toolName === 'inspect_host') {
      const fields = Array.isArray(input?.fields)
        ? input.fields.filter((item): item is string => typeof item === 'string' && item.length > 0)
        : [];
      if (fields.length > 0) return fields.join(', ');
    }
  }
  const path = variant === 'write' || variant === 'edit' ? toolFilePath(node) : null;
  if (path) return path.split('\n')[0] ?? path;
  const keys: Record<AiToolVariant, readonly string[]> = {
    terminal: ['description', 'explanation', 'command', 'cmd'],
    read: ['path', 'file_path', 'filePath', 'url'],
    search: ['query', 'pattern', 'path'],
    web: ['query', 'url'],
    write: ['path', 'file_path', 'filePath'],
    edit: ['path', 'file_path', 'filePath'],
    code: ['description', 'language'],
    plan: ['explanation'],
    generic: ['description', 'explanation', 'summary', 'intent', 'goal'],
  };
  const inputSummary = firstString(input, keys[variant]);
  return inputSummary?.split('\n')[0];
}

function toolSummary(node: ToolNode, variant: AiToolVariant): string {
  if (node.state === 'failed' || node.state === 'rejected') {
    const failure = node.error || node.summary || outputText(node);
    if (failure) return failure.split('\n')[0] ?? failure;
  }
  return toolInputSummary(node, variant)
    ?? (node.summary ? node.summary.split('\n')[0] : undefined)
    ?? node.title
    ?? node.name;
}

function localizedPlanSummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  const input = asRecord(node.input);
  const explanation = firstString(input, ['explanation']);
  if (explanation) return explanation.split('\n')[0] ?? explanation;

  const counts = { inProgress: 0, pending: 0, completed: 0, blocked: 0, failed: 0 };
  const output = asRecord(node.output);
  const rawSteps = Array.isArray(input?.steps) && input.steps.length > 0
    ? input.steps
    : Array.isArray(output?.steps) && output.steps.length > 0
      ? output.steps
      : null;

  if (rawSteps) {
    for (const step of rawSteps) {
      const status = asRecord(step)?.status;
      if (status === 'in_progress' || status === 'inProgress') counts.inProgress += 1;
      else if (status === 'pending') counts.pending += 1;
      else if (status === 'completed') counts.completed += 1;
      else if (status === 'blocked') counts.blocked += 1;
      else if (status === 'failed') counts.failed += 1;
    }
  } else if (node.summary.startsWith('Updated task plan:')) {
    const match = (label: string): number => {
      const found = node.summary.match(new RegExp(`(\\d+)\\s+${label}`, 'i'));
      return found ? Number.parseInt(found[1], 10) : 0;
    };
    counts.inProgress = match('in progress');
    counts.pending = match('pending');
    counts.completed = match('completed');
    counts.blocked = match('blocked');
    counts.failed = match('failed');
  } else {
    return null;
  }

  const parts = [
    counts.inProgress > 0 ? t('ai.workspace.tasks.inProgress', { count: counts.inProgress }) : null,
    counts.pending > 0 ? t('ai.workspace.tasks.pending', { count: counts.pending }) : null,
    counts.completed > 0 ? t('ai.workspace.tasks.completed', { count: counts.completed }) : null,
    counts.blocked > 0 ? t('ai.workspace.tasks.blocked', { count: counts.blocked }) : null,
    counts.failed > 0 ? t('ai.workspace.tasks.failed', { count: counts.failed }) : null,
  ].filter((part): part is string => part !== null);

  return parts.length > 0 ? parts.join(t('ai.workspace.turnProcess.separator')) : null;
}

const APP_SECTION_LABEL_KEYS: Record<string, LocaleKey> = {
  workbench: 'section.workbench',
  terminal: 'section.terminal',
  sftp: 'section.sftp',
};

const APP_WORKBENCH_TAB_LABEL_KEYS: Record<string, LocaleKey> = {
  connections: 'workbench.connections.title',
  portForwards: 'workbench.portForwards.title',
  knownHosts: 'workbench.knownHosts.title',
  keychain: 'workbench.keychain.title',
  monitor: 'workbench.monitor.title',
  logs: 'workbench.logs.title',
};

const APP_SETTINGS_SECTION_LABEL_KEYS: Record<string, LocaleKey> = {
  appearance: 'settings.appearance.title',
  general: 'settings.general.title',
  notifications: 'settings.notifications.title',
  terminal: 'settings.terminal.title',
  sftp: 'settings.sftp.title',
  ai: 'settings.ai.title',
  storage: 'settings.storage.title',
  shortcuts: 'settings.shortcuts.title',
  experimental: 'settings.experimental.title',
  feedback: 'settings.feedback.title',
};

const APP_INSPECT_RESOURCE_LABEL_KEYS: Record<AppInspectResource, LocaleKey> = {
  profiles: 'ai.workspace.tool.appInspect.resource.profiles',
  terminals: 'ai.workspace.tool.appInspect.resource.terminals',
  portForwards: 'ai.workspace.tool.appInspect.resource.portForwards',
  sessions: 'ai.workspace.tool.appInspect.resource.sessions',
  aiProviders: 'ai.workspace.tool.appInspect.resource.aiProviders',
};

function localizedAppControlSummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  const toolName = node.nativeName ?? node.name;
  const input = asRecord(node.input);
  const output = asRecord(node.output);
  const action = asRecord(output?.action);

  if (node.name === 'app_inspect' || toolName === 'app_inspect') {
    const resource = firstString(output, ['resource']) ?? firstString(input, ['resource']);
    const resourceKey = isAppInspectResource(resource) ? APP_INSPECT_RESOURCE_LABEL_KEYS[resource] : undefined;
    if (!resourceKey) return null;
    const resourceLabel = t(resourceKey);
    const total = firstNumber(output, ['total']);
    if (total !== null) {
      return t('ai.workspace.tool.appInspect.count', { resource: resourceLabel, total });
    }
    return resourceLabel;
  }

  if (node.name === 'app_navigate' || toolName === 'app_navigate') {
    const actionType = firstString(action, ['type']);
    const inputTarget = firstString(input, ['target']);

    if (actionType === 'navigateSection' || inputTarget === 'section' || inputTarget === 'workbenchTab') {
      const section = firstString(action, ['section'])
        ?? (inputTarget === 'workbenchTab' ? 'workbench' : firstString(input, ['section']));
      const workbenchTab = firstString(action, ['workbenchTab']) ?? firstString(input, ['workbenchTab']);
      const sectionLabel = section && APP_SECTION_LABEL_KEYS[section] ? t(APP_SECTION_LABEL_KEYS[section]) : null;
      const tabLabel = workbenchTab && APP_WORKBENCH_TAB_LABEL_KEYS[workbenchTab]
        ? t(APP_WORKBENCH_TAB_LABEL_KEYS[workbenchTab])
        : null;
      if (sectionLabel && tabLabel) return `${sectionLabel} / ${tabLabel}`;
      return tabLabel ?? sectionLabel;
    }

    if (actionType === 'navigateSettings' || inputTarget === 'settings') {
      const settingsSection = firstString(action, ['settingsSection'])
        ?? firstString(input, ['settingsSection'])
        ?? 'general';
      const sectionLabel = APP_SETTINGS_SECTION_LABEL_KEYS[settingsSection]
        ? t(APP_SETTINGS_SECTION_LABEL_KEYS[settingsSection])
        : null;
      const settingsTitle = t('workbench.settings.title');
      return sectionLabel ? `${settingsTitle} / ${sectionLabel}` : settingsTitle;
    }

    if (actionType === 'focusTerminal' || inputTarget === 'terminal') {
      const terminalSessionId = firstString(action, ['terminalSessionId']) ?? firstString(input, ['terminalSessionId']);
      const subtitle = firstString(output, ['subtitle']);
      const target = subtitle && subtitle !== terminalSessionId ? subtitle : null;
      return target
        ? t('ai.workspace.tool.appNavigate.focusTerminal', { target })
        : t('ai.workspace.tool.appNavigate.focusTerminalGeneric');
    }

    if (actionType === 'openSftpPath' || inputTarget === 'sftpPath') {
      const path = firstString(output, ['subtitle'])
        ?? firstString(action, ['path'])
        ?? firstString(input, ['path']);
      const profileId = firstString(action, ['profileId']) ?? firstString(input, ['profileId']);
      const rawTitle = firstString(output, ['title']);
      const profileName = rawTitle?.startsWith('Open SFTP ') ? rawTitle.slice('Open SFTP '.length).trim() : null;
      const readableProfile = profileName && profileName !== profileId ? profileName : null;
      const sftpLabel = t('section.sftp');
      if (readableProfile && path) return `${sftpLabel} · ${readableProfile} (${path})`;
      if (path) return `${sftpLabel} · ${path}`;
      return readableProfile ? `${sftpLabel} · ${readableProfile}` : sftpLabel;
    }

    if (actionType === 'openHostTool' || inputTarget === 'hostTool') {
      const hostTool = firstString(action, ['tool']) ?? firstString(input, ['hostTool']);
      if (hostTool === 'overview') return t('ai.workspace.tool.appNavigate.hostOverview');
      if (hostTool === 'portForward') return t('workbench.portForwards.title');
      if (hostTool === 'agentSecurity') return t('workbench.connections.agentSecurity');
      return null;
    }

    if (actionType === 'openAgentSession' || inputTarget === 'agentSession') {
      return t('ai.workspace.tool.appNavigate.openSession');
    }
    return null;
  }

  if (node.name === 'app_propose_action' || toolName === 'app_propose_action') {
    const summary = firstString(input, ['summary']) ?? firstString(output, ['summary', 'title']);
    return summary?.split('\n')[0] ?? null;
  }

  if (node.name === 'app_terminal' || toolName === 'app_terminal') {
    const actionType = firstString(action, ['type']);
    const inputAction = firstString(input, ['action']);
    if (actionType === 'connectTerminalProfile' || inputAction === 'openProfile') {
      const profileId = firstString(action, ['profileId']) ?? firstString(input, ['profileId']);
      const subtitle = firstString(output, ['subtitle']);
      const target = subtitle && subtitle !== profileId ? subtitle : null;
      return target
        ? t('ai.workspace.tool.appTerminal.connect', { target })
        : t('ai.workspace.tool.appTerminal.connectGeneric');
    }
    if (actionType === 'openLocalTerminal' || inputAction === 'openLocal') {
      return t('ai.workspace.tool.appTerminal.openLocal');
    }
    if (actionType === 'focusTerminal' || inputAction === 'focus') {
      const terminalSessionId = firstString(action, ['terminalSessionId']) ?? firstString(input, ['terminalSessionId']);
      const subtitle = firstString(output, ['subtitle']);
      const target = subtitle && subtitle !== terminalSessionId ? subtitle : null;
      return target
        ? t('ai.workspace.tool.appNavigate.focusTerminal', { target })
        : t('ai.workspace.tool.appNavigate.focusTerminalGeneric');
    }
    return null;
  }

  if (node.name === 'app_session' || toolName === 'app_session') {
    const sessionAction = firstString(output, ['sessionAction']) ?? firstString(input, ['action']);
    const title = firstString(output, ['title']) ?? firstString(input, ['title']);
    if (sessionAction === 'create' && title) {
      return t('ai.workspace.tool.appSession.create', { title });
    }
    if (sessionAction === 'open') {
      return t('ai.workspace.tool.appSession.open');
    }
    if (sessionAction === 'sendPrompt' && title) {
      return t('ai.workspace.tool.appSession.sendPrompt', { title });
    }
    if (sessionAction === 'status') {
      const list = Array.isArray(output?.sessions) ? output.sessions : [];
      if (list.length === 1) {
        const first = asRecord(list[0]);
        const singleTitle = firstString(first, ['title']);
        if (singleTitle) return t('ai.workspace.tool.appSession.statusSingle', { title: singleTitle });
      }
      if (list.length > 0) {
        return t('ai.workspace.tool.appSession.status', { count: list.length });
      }
      return t('ai.workspace.tool.title.appSession');
    }
    if (sessionAction === 'wait') {
      if (output?.hasWaitingApprovalOrQuestion === true && Array.isArray(output.sessions)) {
        const waitingEntry = output.sessions
          .map((item) => asRecord(item))
          .find((item) => item && typeof item.waitingReason === 'string');
        const waitingTitle = firstString(waitingEntry ?? null, ['title']);
        if (waitingTitle) {
          return t('ai.workspace.tool.appSession.waitApproval', { title: waitingTitle });
        }
      }
      return t('ai.workspace.tool.appSession.wait');
    }
    if (sessionAction === 'readResult') {
      const result = asRecord(output?.result);
      const resultTitle = firstString(result, ['title']);
      return resultTitle
        ? t('ai.workspace.tool.appSession.readResult', { title: resultTitle })
        : t('ai.workspace.tool.appSession.readResultGeneric');
    }
    if (sessionAction === 'stop') {
      return title
        ? t('ai.workspace.tool.appSession.stop', { title })
        : t('ai.workspace.tool.appSession.stopGeneric');
    }
    return null;
  }

  return null;
}

export function toolDisplaySummary(node: ToolNode, t: ReturnType<typeof useI18n>['t']): string {
  const variant = classifyAiTool(node.name, node.nativeName);
  if (node.recoveredByToolKey) {
    if (node.name === 'read_tool_result') return t('ai.workspace.tool.recoveredSummary');
    const targetPath = toolInputSummary(node, variant);
    const recoveredLabel = t('ai.workspace.tool.retryRecoveredSummary');
    return targetPath ? `${targetPath} · ${recoveredLabel}` : recoveredLabel;
  }
  if (node.state === 'uncertain') return t('ai.workspace.tool.uncertain');
  if (node.state !== 'failed' && node.state !== 'rejected') {
    if (variant === 'plan') {
      const planSummary = localizedPlanSummary(node, t);
      if (planSummary) return planSummary;
    }
    const appSummary = localizedAppControlSummary(node, t);
    if (appSummary) return appSummary;
    const transferSummary = localizedTransferSummary(node, t);
    if (transferSummary) return transferSummary;
    const skillSummary = localizedSkillToolSummary(node);
    if (skillSummary) return skillSummary;
    const proposeSkillSummary = localizedProposeSkillSummary(node, t);
    if (proposeSkillSummary) return proposeSkillSummary;
    const recordHostFactsSummary = localizedRecordHostFactsSummary(node, t);
    if (recordHostFactsSummary) return recordHostFactsSummary;
    const proposeMemorySummary = localizedProposeMemorySummary(node, t);
    if (proposeMemorySummary) return proposeMemorySummary;
    const recallHostHistorySummary = localizedRecallHostHistorySummary(node, t);
    if (recallHostHistorySummary) return recallHostHistorySummary;
    const mcpSummary = localizedMcpToolSummary(node);
    if (mcpSummary) return mcpSummary;
    const httpProbeSummary = localizedHttpProbeSummary(node, t);
    if (httpProbeSummary) return httpProbeSummary;
    const diagnosticSummary = localizedDiagnosticSummary(node, t);
    if (diagnosticSummary) return diagnosticSummary;
    const terminalInteractiveSummary = localizedTerminalInteractiveSummary(node, t);
    if (terminalInteractiveSummary) return terminalInteractiveSummary;
    const vimSummary = localizedVimBridgeSummary(node, t);
    if (vimSummary) return vimSummary;
  }
  const raw = toolSummary(node, variant);
  if (node.state === 'failed' || node.state === 'rejected') {
    const translated = aiErrorMessage(raw, t);
    if (translated !== raw) return translated;
    const inputSummary = toolInputSummary(node, variant)
      ?? (node.state === 'rejected' && node.approval
        ? formatApprovalDetail(node.approval, t) ?? undefined
        : undefined);
    if (inputSummary) return inputSummary;
    return t(node.state === 'rejected' && !isPreparationValidationFailure(node)
      ? 'ai.workspace.tool.rejected' : 'ai.workspace.tool.failureSummary');
  }
  return raw === 'Agent orchestration' ? t('ai.workspace.tool.title.orchestration') : raw;
}

const USER_FACING_OUTPUT_KEYS = [
  'combinedOutput', 'stdout', 'stderr', 'content', 'entries', 'matches',
  'body', 'diff', 'hunks', 'steps', 'items', 'observations', 'properties',
  'stages', 'error', 'output', 'text', 'result', 'data',
] as const;

function hasUserFacingOutputField(output: UnknownRecord): boolean {
  return USER_FACING_OUTPUT_KEYS.some((key) => output[key] !== undefined && output[key] !== null);
}

function isMachineReceiptOnly(node: ToolNode, output: UnknownRecord | null): boolean {
  if (!output) return false;
  if (isUnexecutedRejectedTool(node)) return true;
  if (hasUserFacingOutputField(output)) return false;
  if (node.state === 'failed') {
    return output.executed === false
      || output.schedulerAdmission === 'notStarted'
      || output.recovery === 'notRestartable'
      || output.started === false;
  }
  if (node.state === 'uncertain') {
    return output.channel !== 'terminal'
      && (output.noAutoReplay === true || output.doNotRetry === true || output.state === 'uncertain');
  }
  return false;
}

function isInputExplanationSummary(node: ToolNode): boolean {
  const input = asRecord(node.input);
  if (!input || !node.summary) return false;
  const explanation = firstString(input, ['explanation', 'summary', 'intent']);
  return explanation !== null && explanation === node.summary;
}

function resultSummaryDiagnostic(node: ToolNode): string | null {
  if (!node.summary) return null;
  return node.output === null && isInputExplanationSummary(node) ? null : node.summary;
}

function failureOnly(node: ToolNode): string | null {
  if (node.state !== 'failed' && node.state !== 'rejected' && node.state !== 'uncertain') return null;
  const output = asRecord(node.output);
  if (node.state === 'rejected' || isMachineReceiptOnly(node, output)) {
    return node.error
      || resultSummaryDiagnostic(node)
      || firstString(output, ['reason', 'detail', 'message', 'code'])
      || null;
  }
  const diagnostic = node.error || resultSummaryDiagnostic(node);
  if (!diagnostic) return null;
  return node.output === null || (typeof node.output === 'string' && node.output.trim() === diagnostic.trim())
    ? diagnostic : null;
}

export function toolErrorIsInOutput(node: ToolNode): boolean {
  return Boolean(node.error && (failureOnly(node) || bounded(outputText(node)).includes(node.error.trim())));
}

function FailureSurface({ node, diagnostic, showCopyActions, scrollable, headerAction }: {
  readonly node: ToolNode;
  readonly diagnostic: string;
  readonly showCopyActions: boolean;
  readonly scrollable: boolean;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden" data-ai-tool-view="error">
      {headerAction && (
        <ToolSurfaceHeader title={t('ai.workspace.tool.outputLabel')}>
          {headerAction}
        </ToolSurfaceHeader>
      )}
      <AiToolContentRegion text={showCopyActions ? diagnostic : undefined} label={t('ai.workspace.tool.copyOutput')}>
        <pre tabIndex={0} className={cn(AI_CONTENT_CODE_CLASS, 'ai-detail-code ai-tool-text whitespace-pre-wrap [overflow-wrap:anywhere]', scrollable ? 'max-h-65 overflow-auto' : 'overflow-visible')} data-error={(!node.recoveredByToolKey && node.state !== 'uncertain') || undefined}>
          <code>{bounded(diagnostic)}</code>
        </pre>
      </AiToolContentRegion>
    </div>
  );
}

function toolTitle(
  node: ToolNode,
  variant: AiToolVariant,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (node.name === 'skill' || node.nativeName === 'skill') return t('ai.workspace.tool.title.skill');
  if (node.name === 'propose_skill' || node.nativeName === 'propose_skill') return t('ai.workspace.tool.title.proposeSkill');
  if (node.name === 'ask_user_question' || node.nativeName === 'ask_user_question') return t('ai.workspace.question.historyTitle');
  if (node.name === 'request_user_action' || node.nativeName === 'request_user_action') return t('ai.workspace.question.actionHistoryTitle');
  if (node.name === 'app_inspect' || node.nativeName === 'app_inspect') return t('ai.workspace.tool.title.appInspect');
  if (node.name === 'app_navigate' || node.nativeName === 'app_navigate') return t('ai.workspace.tool.title.appNavigate');
  if (node.name === 'app_propose_action' || node.nativeName === 'app_propose_action') return t('ai.workspace.tool.title.appPropose');
  if (node.name === 'app_configure_ai' || node.nativeName === 'app_configure_ai') return t('ai.workspace.tool.title.appConfigureAi');
  if (node.name === 'app_terminal' || node.nativeName === 'app_terminal') return t('ai.workspace.tool.title.appTerminal');
  if (node.name === 'app_session' || node.nativeName === 'app_session') return t('ai.workspace.tool.title.appSession');
  if (node.name === 'record_host_facts' || node.nativeName === 'record_host_facts') return t('ai.workspace.tool.title.recordHostFacts');
  if (node.name === 'propose_memory' || node.nativeName === 'propose_memory') return t('ai.workspace.tool.title.proposeMemory');
  if (node.name === 'recall_host_history' || node.nativeName === 'recall_host_history') return t('ai.workspace.tool.title.recallHostHistory');
  if (node.name === 'trash_file') return t('ai.workspace.approval.action.trashFile');
  if (node.name === 'transfer_file' || node.nativeName === 'transfer_file') return t('ai.workspace.tool.title.transferFile');
  if (node.name === 'call_mcp_tool' || node.nativeName === 'call_mcp_tool') return t('ai.workspace.tool.title.mcp');
  if (node.name === 'probe_http' || node.nativeName === 'probe_http') return t('ai.workspace.tool.title.httpProbe');
  if (node.name === 'inspect_host' || node.nativeName === 'inspect_host') return t('ai.workspace.tool.title.inspectHost');
  if (node.name === 'inspect_service' || node.nativeName === 'inspect_service') return t('ai.workspace.tool.title.inspectService');
  if (node.name === 'query_logs' || node.nativeName === 'query_logs') return t('ai.workspace.tool.title.queryLogs');
  if (node.name === 'diagnose_endpoint' || node.nativeName === 'diagnose_endpoint') return t('ai.workspace.tool.title.diagnoseEndpoint');
  if (node.name === 'read_terminal' || node.nativeName === 'read_terminal') return t('ai.workspace.tool.title.readTerminal');
  if (node.name === 'wait_terminal' || node.nativeName === 'wait_terminal') return t('ai.workspace.tool.title.waitTerminal');
  if (node.name === 'write_terminal_input' || node.nativeName === 'write_terminal_input') return t('ai.workspace.tool.title.writeTerminalInput');
  if (node.name === 'write_process_input' || node.nativeName === 'write_process_input'
    || node.name === 'write_stdin' || node.nativeName === 'write_stdin') return t('ai.workspace.tool.title.writeProcessInput');
  if (node.name === 'kill_process' || node.nativeName === 'kill_process') return t('ai.workspace.tool.title.killProcess');
  if (node.name === 'inspect_vim_buffer' || node.nativeName === 'inspect_vim_buffer') return t('ai.workspace.tool.title.inspectVim');
  if (node.name === 'insert_vim_text' || node.nativeName === 'insert_vim_text') return t('ai.workspace.tool.title.insertVim');
  if (node.name === 'save_vim_buffer' || node.nativeName === 'save_vim_buffer') return t('ai.workspace.tool.title.saveVim');
  if (node.name === 'close_vim_editor' || node.nativeName === 'close_vim_editor') return t('ai.workspace.tool.title.closeVim');
  const fleetTitleKey = FLEET_TOOL_TITLE_KEYS[node.nativeName ?? node.name] ?? FLEET_TOOL_TITLE_KEYS[node.name];
  if (fleetTitleKey) return t(fleetTitleKey);
  const subagentAction = subagentToolAction(node.name, node.nativeName);
  if (subagentAction === 'inspect') return t('ai.workspace.tool.title.inspectSubagent');
  if (subagentAction === 'cancel') return t('ai.workspace.tool.title.cancelSubagent');
  if (node.title === 'Agent orchestration') return t('ai.workspace.tool.title.orchestration');
  if (variant !== 'generic' || !node.title || node.title === node.name || node.title === node.nativeName) {
    return t(titleKey(variant));
  }
  return node.title;
}

export function toolLiveActionSummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const variant = classifyAiTool(node.name, node.nativeName);
  const title = toolTitle(node, variant, t);
  const summary = toolDisplaySummary(node, t).trim();
  const hasDetail = Boolean(summary && summary !== title && summary !== node.name && summary !== node.nativeName);
  if (node.state === 'preparing') {
    return hasDetail
      ? t('ai.workspace.turnProcess.runningAction', { action: t('ai.workspace.turnProcess.preparingTool', { tool: title }), detail: summary })
      : t('ai.workspace.turnProcess.preparingTool', { tool: title });
  }
  if (node.state === 'approval') {
    return hasDetail
      ? t('ai.workspace.turnProcess.approvalAction', { detail: summary })
      : t('ai.workspace.turnProcess.approvalAction', { detail: title });
  }
  return hasDetail
    ? t('ai.workspace.turnProcess.runningAction', { action: title, detail: summary })
    : t('ai.workspace.turnProcess.runningTool', { tool: title });
}

function TerminalOutputText({ text }: { text: string }) {
  const lines = useMemo(() => {
    const result = bounded(text).split(/\r?\n/u);
    // A final line terminator ends the previous line; it is not another row.
    if (result.length > 1 && result[result.length - 1] === '') result.pop();
    return result;
  }, [text]);
  return (
    <>
      {lines.map((line, index) => <div key={index} className="ai-block-line min-h-[18px] whitespace-pre">{line || '\u00a0'}</div>)}
    </>
  );
}

export function AiToolCopyButton({ text, label, className, showCopiedTooltip = true, placement = 'overlay', errorLabel }: {
  readonly text: string;
  readonly label?: string;
  readonly className?: string;
  readonly showCopiedTooltip?: boolean;
  readonly placement?: 'overlay' | 'inline';
  readonly errorLabel?: string;
}) {
  const { t } = useI18n();
  const { copied, copy } = useCopyFeedback(errorLabel);
  return (
    <Tooltip>
      <TooltipTrigger
        render={(
          <Button
            type="button"
            variant="ghost"
            size={placement === 'inline' ? 'icon-sm' : 'icon-xs'}
            className={cn(placement === 'inline' ? 'static shrink-0' : 'ai-tool-copy-button absolute top-2 right-1 z-10', className)}
            aria-label={copied ? t('common.copied') : (label ?? t('common.copy'))}
            onClick={() => { void copy(text); }}
          />
        )}
      >
        {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
      </TooltipTrigger>
      {(!copied || showCopiedTooltip) && (
        <TooltipContent>{copied ? t('common.copied') : (label ?? t('common.copy'))}</TooltipContent>
      )}
    </Tooltip>
  );
}

function ToolSurfaceHeader({ title, icon: Icon, copyText, copyLabel, className, titleClassName, children }: {
  readonly title: ReactNode;
  readonly icon?: ComponentType<React.SVGProps<SVGSVGElement>>;
  readonly copyText?: string;
  readonly copyLabel?: string;
  readonly className?: string;
  readonly titleClassName?: string;
  readonly children?: ReactNode;
}) {
  return (
    <div className={cn(AI_CONTENT_HEADER_CLASS, 'ai-block-banner ai-tool-surface-header', className)} data-ai-copy-region={copyText ? '' : undefined}>
      {Icon && <Icon className="shrink-0" aria-hidden="true" />}
      <AiContentTitle className={cn('flex-1', titleClassName)}>{title}</AiContentTitle>
      {children}
      {copyText && <AiToolCopyButton text={copyText} label={copyLabel} className="static shrink-0" />}
    </div>
  );
}

function AiToolContentRegion({ children, text, label, className, showCopiedTooltip }: {
  readonly children: ReactNode;
  readonly text?: string;
  readonly label?: string;
  readonly className?: string;
  readonly showCopiedTooltip?: boolean;
}) {
  return (
    <div className={cn('ai-tool-content-region relative min-w-0', className)} data-ai-copy-region>
      {children}
      {text && <AiToolCopyButton text={text} label={label} className="top-1 right-3.5" showCopiedTooltip={showCopiedTooltip} />}
    </div>
  );
}

function ToolScrollArea({ children, className, contentClassName, viewportClassName, scrollable, view, label, horizontal = true, viewportRef, onViewportScroll }: {
  readonly children: ReactNode;
  readonly className: string;
  readonly contentClassName?: string;
  readonly viewportClassName?: string;
  readonly scrollable: boolean;
  readonly view?: 'generic' | 'diff';
  readonly label?: string;
  readonly horizontal?: boolean;
  readonly viewportRef?: RefObject<HTMLDivElement | null>;
  readonly onViewportScroll?: () => void;
}) {
  // Embedded previews delegate vertical scrolling to their parent section while
  // keeping the shared ScrollArea for horizontal scrolling.
  if (!scrollable) {
    if (!horizontal) {
      return (
        <div
          ref={viewportRef}
          onScroll={onViewportScroll}
          className={cn(className, contentClassName, 'max-h-none overflow-hidden')}
          data-ai-tool-view={view}
        >
          {children}
        </div>
      );
    }
    return (
      <ScrollArea
        className={cn('flex min-h-0 flex-col overflow-hidden', className, 'max-h-none')}
        data-ai-tool-view={view}
        vertical={false}
        horizontal
        viewportRender={(
          <div
            ref={viewportRef}
            onScroll={onViewportScroll}
            className={cn('ai-tool-scroll-viewport h-auto min-w-0', viewportClassName)}
            aria-label={label}
            style={{ overflowY: 'hidden' }}
          />
        )}
      >
        <ScrollAreaContent className={cn('min-w-0', contentClassName)} style={{ minWidth: 0 }}>
          {children}
        </ScrollAreaContent>
      </ScrollArea>
    );
  }
  return (
    <ScrollArea
      className={cn('ai-tool-scroll-area flex min-h-0 flex-col overflow-hidden', className)}
      data-ai-tool-view={view}
      horizontal={horizontal}
      viewportRender={<div ref={viewportRef} onScroll={onViewportScroll} className={cn('ai-tool-scroll-viewport h-auto min-h-0 min-w-0 flex-1', viewportClassName)} aria-label={label} style={horizontal ? undefined : { overflowX: 'hidden' }} />}
    >
      <ScrollAreaContent className={cn('min-w-0', contentClassName)} style={{ minWidth: 0 }}>
        {children}
      </ScrollAreaContent>
    </ScrollArea>
  );
}

const TOOL_OUTPUT_FADE_CLASS = 'data-[overflow-y-end]:scroll-fade-b';

function ToolExecutionFooter({ children, className, succeeded, running }: {
  readonly children: ReactNode;
  readonly className: string;
  readonly succeeded: boolean;
  readonly running?: boolean;
}) {
  return (
    <div className={cn(AI_CONTENT_HEADER_CLASS, 'flex-wrap justify-end', className)}>
      {running ? <LoaderCircleIcon className="size-3 shrink-0 animate-spin" aria-hidden="true" />
        : succeeded && <CheckIcon className="size-3 shrink-0" aria-hidden="true" />}
      {children}
    </div>
  );
}

const LIVE_SCROLL_FOLLOW_THRESHOLD = 8;

function TerminalSurface({ node, showCopyActions, scrollable, showInput, headerAction }: { node: ToolNode; showCopyActions: boolean; scrollable: boolean; showInput: boolean; headerAction?: ReactNode }) {
  const { t } = useI18n();
  const input = asRecord(node.input);
  const rawOutput = outputText(node);
  const liveOutput = useToolLiveOutput(node.sessionId, node.callId, node.state === 'running');
  const usingLive = node.state === 'running' && !rawOutput && liveOutput !== null;
  const isAlternateScreen = usingLive && liveOutput.alternateScreen;
  const effectiveRaw = usingLive ? (isAlternateScreen ? '' : liveOutput.tail) : rawOutput;
  const output = useMemo(() => renderTerminalTranscript(effectiveRaw), [effectiveRaw]);
  const viewportRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);
  const handleViewportScroll = (): void => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    followingRef.current = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= LIVE_SCROLL_FOLLOW_THRESHOLD;
  };
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !followingRef.current) return;
    if (usingLive && output) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  }, [usingLive, output]);
  const command = firstString(input, ['command', 'cmd', 'script']) ?? formatToolValue(node.input);
  const displayCommand = command || node.name;
  const observedJob = node.backgroundJob;
  const isBackground = input?.background === true || Boolean(observedJob);
  const outputRecord = asRecord(node.output);
  const rawExecution = firstString(outputRecord, ['execution']);
  const rawState = firstString(outputRecord, ['state']);
  const observedExecution = observedJob
    ? observedJob.observing || observedJob.state === 'running' ? 'running'
      : observedJob.state === 'exited' ? 'completed'
        : observedJob.state === 'rejected' ? 'notStarted'
          : observedJob.state === 'uncertain' ? 'unknown' : null
    : null;
  const execution = observedExecution ?? rawExecution ?? (rawState === 'running' ? 'running' : null);
  const executionLabel: LocaleKey | null = execution === 'running'
    ? (isBackground && !observedJob ? 'ai.workspace.tool.execution.started' : 'ai.workspace.tool.execution.running')
    : execution === 'completed' ? 'ai.workspace.tool.execution.completed'
      : execution === 'notStarted' ? 'ai.workspace.tool.execution.notStarted'
        : execution === 'unknown' ? 'ai.workspace.tool.uncertain' : null;
  const job = asRecord(outputRecord?.job);
  const processHandle = observedJob?.processHandle
    ?? firstString(outputRecord, ['processHandle', 'process_handle'])
    ?? firstString(job, ['processHandle', 'process_handle']);
  const exitCode = execution && execution !== 'completed' ? null
    : observedJob
      ? observedJob.exitCode
      : firstNumber(execution === 'completed' && job ? job : outputRecord, ['exitCode', 'exit_code', 'code']);
  const hasFailedExit = exitCode !== null && exitCode !== 0;
  const succeeded = exitCode === 0;
  const backgroundLaunchOnly = isBackground && !observedJob && execution !== 'completed' && exitCode === null && node.state === 'succeeded';
  const showSuccessIcon = succeeded || (!isBackground && execution === null && exitCode === null && node.state === 'succeeded');
  const showRunningIcon = isBackground && (node.state === 'running' || Boolean(observedJob?.observing));
  const exitStatus = hasFailedExit && <span className="ai-terminal-exit shrink-0">{t('ai.workspace.tool.exitCode', { code: exitCode })}</span>;
  const footerLabel: LocaleKey = succeeded
    ? 'ai.workspace.tool.execution.succeeded'
    : executionLabel ?? (backgroundLaunchOnly ? 'ai.workspace.tool.execution.started' : `ai.workspace.tool.${node.state}` as LocaleKey);
  const showBackgroundNotice = isBackground
    && !output
    && !isAlternateScreen
    && node.state !== 'running'
    && node.state !== 'failed'
    && node.state !== 'rejected'
    && node.state !== 'uncertain'
    && execution !== 'notStarted'
    && execution !== 'unknown'
    && !hasFailedExit;
  const sandboxViolationRecord = asRecord(outputRecord?.sandboxViolation);
  const rawViolationCategory = firstString(sandboxViolationRecord, ['category']);
  const blockedDomains = Array.isArray(sandboxViolationRecord?.blockedDomains)
    ? sandboxViolationRecord.blockedDomains.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const remoteProfileId = firstString(sandboxViolationRecord, ['remoteProfileId'])
    ?? firstString(outputRecord, ['remoteProfileId']);
  const strictL3Locked = sandboxViolationRecord?.strictL3 === true || outputRecord?.strictL3 === true;
  const redactedCount = typeof outputRecord?.redactedCount === 'number' && outputRecord.redactedCount > 0
    ? outputRecord.redactedCount
    : 0;
  const { error: showError, success: showSuccess } = useToast();
  const networkMode = useAiSettingsStore((state) => state.agentSandboxNetworkMode);
  const networkAllowlist = useAiSettingsStore((state) => state.agentSandboxNetworkAllowlist);
  const networkSaving = useAiSettingsStore((state) => state.agentSandboxNetworkSaving);
  const allowSandboxDomain = useAiSettingsStore((state) => state.allowSandboxDomain);
  const sessionSandboxDomains = useSessionSandboxDomainsStore((state) => (
    node.sessionId ? (state.domainsBySession[node.sessionId] ?? EMPTY_SANDBOX_DOMAINS) : EMPTY_SANDBOX_DOMAINS
  ));
  const setSessionDomains = useSessionSandboxDomainsStore((state) => state.setSessionDomains);
  const [sessionAllowSaving, setSessionAllowSaving] = useState(false);
  const [profileAllowedDomains, setProfileAllowedDomains] = useState<string[]>([]);
  const [profileAllowSaving, setProfileAllowSaving] = useState(false);
  const sandboxViolationKey: LocaleKey | null = rawViolationCategory === 'networkBlocked'
    ? 'ai.sandbox.violation.networkBlocked'
    : rawViolationCategory === 'filesystemDenied'
      ? 'ai.sandbox.violation.filesystemDenied'
      : rawViolationCategory === 'resourceLimit'
        ? 'ai.sandbox.violation.resourceLimit'
        : null;
  const backgroundNoticeLabel: LocaleKey = observedJob?.state === 'exited'
    ? 'ai.workspace.tool.backgroundCompleted'
    : 'ai.workspace.tool.backgroundStarted';
  const showOutputSection = Boolean(output || isAlternateScreen || showBackgroundNotice || (node.state !== 'running' && node.output !== null));
  const terminalTitle = isBackground ? (
    <span className="inline-flex items-center gap-1.5">
      <span>{t('ai.workspace.tool.shell')}</span>
      <Badge variant="secondary" size="sm" data-ai-terminal-background="" className={BADGE_TONES.sky}>
        {t('ai.workspace.tool.background')}
      </Badge>
    </span>
  ) : t('ai.workspace.tool.shell');
  const commandTitle = <>
    <AiToolContentRegion text={showCopyActions ? command : undefined} label={t('ai.workspace.tool.copyCommand')} showCopiedTooltip={false}>
      <div className="ai-terminal-command-row flex min-w-0 items-start py-1 pl-3.5">
        <AiContentTitle
          className="flex-1"
          buttonClassName="ai-terminal-command pr-3.5"
          leading={<span className="ai-terminal-prompt shrink-0 select-none" aria-hidden="true">$</span>}
          collapsible
          customScrollbar
          expandLabel={t('ai.workspace.tool.expandCommand')}
          collapseLabel={t('ai.workspace.tool.collapseCommand')}
        >
          {displayCommand}
        </AiContentTitle>
      </div>
    </AiToolContentRegion>
  </>;
  return (
    <div
      className="ai-terminal-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="terminal"
      data-running={node.state === 'running' || undefined}
      data-live-output={usingLive || undefined}
      data-background={isBackground || undefined}
    >
      <ToolSurfaceHeader className="ai-terminal-header" title={terminalTitle}>
        {((usingLive && liveOutput.truncated) || (!usingLive && outputRecord?.truncated === true)) && !isAlternateScreen && (
          <span className="shrink-0 text-xs text-muted-foreground" data-ai-live-truncated="">
            {t('ai.workspace.tool.showingRecentOutput')}
          </span>
        )}
        {!showInput && <>
          {executionLabel && <span className="shrink-0" data-ai-terminal-execution={execution}>{t(executionLabel)}</span>}
          {exitStatus}
        </>}
        {headerAction}
      </ToolSurfaceHeader>
      <div className="ai-terminal-output relative m-0 min-w-0 max-w-full">
        {showInput && commandTitle}
        {showOutputSection && <div className={showInput ? 'mt-2' : undefined} data-ai-terminal-output>
          {showBackgroundNotice ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3.5 pb-2 text-xs text-muted-foreground" data-ai-terminal-background-notice="">
              <span>{t(backgroundNoticeLabel)}</span>
              {processHandle && (
                <code className="font-mono text-xs opacity-80" data-ai-terminal-handle="">
                  {processHandle}
                </code>
              )}
            </div>
          ) : (
            <AiToolContentRegion text={showCopyActions && !isAlternateScreen ? output : undefined} label={t('ai.workspace.tool.copyOutput')} showCopiedTooltip={false}>
              <ToolScrollArea
                className={cn('ai-terminal-transcript min-w-0 max-w-full', usingLive ? 'max-h-[156px]' : 'max-h-65')}
                viewportClassName={showInput ? TOOL_OUTPUT_FADE_CLASS : undefined}
                scrollable={scrollable}
                label={t('ai.workspace.tool.shell')}
                viewportRef={viewportRef}
                onViewportScroll={handleViewportScroll}
              >
                <div className="px-3.5 pb-3">
                  {isAlternateScreen ? (
                    <span className="text-muted-foreground" data-ai-terminal-interactive="">
                      {t('ai.workspace.tool.interactiveRunning')}
                    </span>
                  ) : output ? (
                    <TerminalOutputText text={output} />
                  ) : (
                    t('ai.workspace.tool.noOutput')
                  )}
                </div>
              </ToolScrollArea>
            </AiToolContentRegion>
          )}
        </div>}
      </div>
      {sandboxViolationKey && (
        <div
          className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-destructive/20 bg-destructive/5 px-3.5 py-1.5 text-xs text-destructive"
          data-ai-sandbox-violation={rawViolationCategory ?? undefined}
        >
          <span className="inline-flex items-center gap-1">
            <ShieldAlertIcon className="size-3.5 shrink-0" />
            <span>{t(sandboxViolationKey)}</span>
          </span>
          {blockedDomains.length > 0 && (
            <span className="font-mono opacity-90" data-ai-sandbox-blocked-domains="">
              {t('ai.sandbox.violation.blockedDomains', { domains: blockedDomains.join(', ') })}
            </span>
          )}
          {rawViolationCategory === 'networkBlocked' && !strictL3Locked && blockedDomains.map((domain) => {
            const normalized = domain.trim().toLowerCase();
            const alreadyProfile = profileAllowedDomains.includes(normalized);
            const alreadyGlobal = !remoteProfileId && networkMode === 'customAllowlist'
              && networkAllowlist.includes(normalized);
            const alreadySession = sessionSandboxDomains.includes(normalized);
            const alreadyAllowed = alreadyProfile || alreadyGlobal || alreadySession;
            return (
              <span key={domain} className="inline-flex flex-wrap items-center gap-1">
                {node.sessionId && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="text-foreground"
                    disabled={alreadyAllowed || sessionAllowSaving || networkSaving || profileAllowSaving}
                    onClick={() => {
                      const sessionId = node.sessionId;
                      if (!sessionId) return;
                      setSessionAllowSaving(true);
                      void invokeAllowSessionSandboxDomain(sessionId, normalized)
                        .then(async (updatedDomains) => {
                          setSessionDomains(sessionId, updatedDomains);
                          const restartState = await restartManagedSandboxTerminalIfOpen(sessionId, {
                            formatTitle: (shell) => t('terminal.sandbox.tabTitle', { shell }),
                          });
                          if (restartState === 'restarted') {
                            showSuccess(t('ai.sandbox.violation.domainAllowedSessionAndRestarted', { domain: normalized }));
                          } else if (restartState === 'busy' || restartState === 'failed') {
                            showSuccess(t('ai.sandbox.violation.domainAllowedSessionNeedsRestart', { domain: normalized }));
                          } else {
                            showSuccess(t('ai.sandbox.violation.domainAllowedSession', { domain: normalized }));
                          }
                        })
                        .catch(() => showError(t('settings.ai.agent.sandboxNetworkSaveFailed')))
                        .finally(() => setSessionAllowSaving(false));
                    }}
                  >
                    {alreadyAllowed
                      ? t('ai.sandbox.violation.domainAlreadyAllowed', { domain: normalized })
                      : t('ai.sandbox.violation.allowDomainSession', { domain: normalized })}
                  </Button>
                )}
                {remoteProfileId ? (
                  !alreadyProfile && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-foreground"
                      disabled={profileAllowSaving || sessionAllowSaving}
                      onClick={() => {
                        setProfileAllowSaving(true);
                        void invokeAppendProfileSandboxDomain(remoteProfileId, normalized)
                          .then(() => {
                            setProfileAllowedDomains((prev) => (prev.includes(normalized) ? prev : [...prev, normalized]));
                            showSuccess(t('ai.sandbox.violation.domainAllowedProfile', { domain: normalized }));
                          })
                          .catch(() => showError(t('settings.ai.agent.sandboxNetworkSaveFailed')))
                          .finally(() => setProfileAllowSaving(false));
                      }}
                    >
                      {t('ai.sandbox.violation.allowDomainProfile')}
                    </Button>
                  )
                ) : (
                  !alreadyGlobal && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-foreground"
                      disabled={networkSaving || sessionAllowSaving}
                      onClick={() => {
                        void allowSandboxDomain(domain)
                          .then(async () => {
                            const restartState = node.sessionId
                              ? await restartManagedSandboxTerminalIfOpen(node.sessionId, {
                                  formatTitle: (shell) => t('terminal.sandbox.tabTitle', { shell }),
                                })
                              : 'not_open';
                            if (restartState === 'restarted') {
                              showSuccess(t('ai.sandbox.violation.domainAllowedAndRestarted', { domain: normalized }));
                            } else if (restartState === 'busy' || restartState === 'failed') {
                              showSuccess(t('ai.sandbox.violation.domainAllowedNeedsRestart', { domain: normalized }));
                            } else {
                              showSuccess(t('ai.sandbox.violation.domainAllowed', { domain: normalized }));
                            }
                          })
                          .catch(() => showError(t('settings.ai.agent.sandboxNetworkSaveFailed')));
                      }}
                    >
                      {node.sessionId
                        ? t('ai.sandbox.violation.allowDomainGlobal')
                        : t('ai.sandbox.violation.allowDomain', { domain: normalized })}
                    </Button>
                  )
                )}
              </span>
            );
          })}
        </div>
      )}
      {redactedCount > 0 && (
        <div
          className="flex items-center gap-1 border-t border-border/60 bg-muted/30 px-3.5 py-1 text-xs text-emerald-700 dark:text-emerald-400"
          data-ai-secret-redacted={redactedCount}
        >
          <ShieldCheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>{t('ai.sandbox.redactedSecrets', { count: redactedCount })}</span>
        </div>
      )}
      {showInput && (
        <ToolExecutionFooter className="ai-terminal-footer" succeeded={showSuccessIcon} running={showRunningIcon}>
          {hasFailedExit ? exitStatus : <span data-ai-terminal-execution={execution}>{t(footerLabel)}</span>}
        </ToolExecutionFooter>
      )}
    </div>
  );
}

function formatReadLinePreview(
  line: string,
  expanded: boolean,
): { readonly text: string; readonly omittedChars: number } {
  if (expanded || line.length <= READ_MAX_LINE_DISPLAY_CHARS) {
    return { text: line || '\u00a0', omittedChars: 0 };
  }
  let cut = READ_MAX_LINE_DISPLAY_CHARS;
  const lastCode = line.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return {
    text: `${line.slice(0, cut)}…`,
    omittedChars: line.length - cut,
  };
}

function estimateReadLineColumns(
  lines: readonly string[],
  expandedLines: ReadonlySet<number>,
): number {
  let maxCols = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? '';
    const limit = expandedLines.has(index) ? raw.length : Math.min(raw.length, READ_MAX_LINE_DISPLAY_CHARS + 1);
    let cols = 0;
    for (let cursor = 0; cursor < limit; cursor += 1) {
      const code = raw.charCodeAt(cursor);
      cols += code === 9 ? 2 : code > 0x7f ? 2 : 1;
    }
    if (!expandedLines.has(index) && raw.length > READ_MAX_LINE_DISPLAY_CHARS) {
      cols += 24;
    }
    if (cols > maxCols) maxCols = cols;
  }
  return maxCols;
}

const EMPTY_EXPANDED_LONG_LINES: ReadonlySet<number> = new Set();
const READ_VIRTUAL_FALLBACK_RECT = { width: 520, height: 260 } as const;

function observeReadViewportRect<T extends Element>(
  instance: Virtualizer<T, Element>,
  cb: (rect: Rect) => void,
): void | (() => void) {
  return observeElementRect(instance, (rect) => {
    // Keep the fallback viewport height while a collapsible panel is at 0px
    // (initial expand frame or non-layout test environments) to prevent a blank flash.
    cb(rect.height > 0 ? rect : READ_VIRTUAL_FALLBACK_RECT);
  });
}

const ReadSurface = memo(function ReadSurface({
  node,
  showCopyActions,
  showInput,
  scrollable,
  maxInitialRows,
  headerAction,
}: {
  readonly node: ToolNode;
  readonly showCopyActions: boolean;
  readonly showInput: boolean;
  readonly scrollable: boolean;
  readonly maxInitialRows?: number;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const input = asRecord(node.input);
  const path = firstString(input, ['path', 'file_path', 'filePath']);
  const label = path
    ?? (node.state === 'failed' || node.state === 'rejected' ? t('ai.workspace.tool.title.read') : node.summary || node.name);
  const outputRecord = asRecord(node.output);
  const output = useMemo(() => outputText(node), [node]);
  const isDirectoryListing = Array.isArray(outputRecord?.entries);
  const isMetadataOnly = Boolean(
    outputRecord
    && !output
    && (outputRecord.encoding === 'metadataOnly'
      || (outputRecord.content === null && typeof outputRecord.byteLength === 'number')),
  );
  const metadataSummary = useMemo(() => {
    if (!isMetadataOnly || !outputRecord) return null;
    const parts = [t('ai.workspace.tool.readMetadataOnly')];
    const byteLength = firstNumber(outputRecord, ['byteLength', 'sizeBytes']);
    if (byteLength !== null) parts.push(formatByteSize(byteLength));
    if (outputRecord.isBinary === true) parts.push(t('ai.workspace.tool.readBinary'));
    const permissions = firstString(outputRecord, ['permissions']);
    if (permissions) parts.push(permissions);
    return parts.join(t('ai.workspace.turnProcess.separator'));
  }, [isMetadataOnly, outputRecord, t]);
  const emptyNotice = useMemo(() => {
    if (output || metadataSummary) return null;
    if (node.output === null && (node.state === 'preparing' || node.state === 'running')) {
      return t('ai.workspace.tool.reading');
    }
    if (isDirectoryListing) return t('ai.workspace.tool.readEmptyDirectory');
    if (node.output === '' || (outputRecord && typeof outputRecord.content === 'string' && outputRecord.content === '')) {
      return t('ai.workspace.tool.readEmptyFile');
    }
    return null;
  }, [isDirectoryListing, metadataSummary, node.output, node.state, output, outputRecord, t]);
  const initialLineLimit = maxInitialRows ?? READ_INITIAL_LINE_LIMIT;
  const [lineLimitState, setLineLimitState] = useState<{ readonly key: string; readonly limit: number }>(() => ({
    key: node.key,
    limit: initialLineLimit,
  }));
  const [expandedLongLinesState, setExpandedLongLinesState] = useState<{
    readonly key: string;
    readonly lines: ReadonlySet<number>;
  }>(() => ({
    key: node.key,
    lines: EMPTY_EXPANDED_LONG_LINES,
  }));
  const expandedLongLines = expandedLongLinesState.key === node.key
    ? expandedLongLinesState.lines
    : EMPTY_EXPANDED_LONG_LINES;
  const expandLongLine = useCallback((lineIndex: number) => {
    setExpandedLongLinesState((prev) => {
      const base = prev.key === node.key ? prev.lines : EMPTY_EXPANDED_LONG_LINES;
      if (base.has(lineIndex)) return prev;
      const next = new Set(base);
      next.add(lineIndex);
      return { key: node.key, lines: next };
    });
  }, [node.key]);
  const preview = useMemo(() => bounded(output), [output]);
  const lines = useMemo(() => preview.split('\n'), [preview]);
  const isVirtualized = scrollable
    && !metadataSummary
    && !emptyNotice
    && lines.length > READ_VIRTUALIZE_LINE_THRESHOLD;
  const effectiveLimit = isVirtualized
    ? lines.length
    : (lineLimitState.key === node.key
      ? Math.max(lineLimitState.limit, initialLineLimit)
      : initialLineLimit);
  const hiddenTailCount = !isVirtualized && lines.length > effectiveLimit
    ? lines.length - effectiveLimit
    : 0;
  const renderedLines = useMemo(
    () => (isVirtualized ? lines : (hiddenTailCount > 0 ? lines.slice(0, effectiveLimit) : lines)),
    [effectiveLimit, hiddenTailCount, isVirtualized, lines],
  );
  const maxVisibleLineCount = isVirtualized ? lines.length : renderedLines.length;
  const maxLineNumberDigits = String(maxVisibleLineCount).length;
  const gutterWidthPx = maxLineNumberDigits >= 5 ? 50 : maxLineNumberDigits === 4 ? 42 : 34;
  const gutterWidthClass = maxLineNumberDigits >= 5
    ? 'w-[50px]'
    : maxLineNumberDigits === 4
      ? 'w-[42px]'
      : 'w-[34px]';
  const maxVirtualCols = useMemo(
    () => (isVirtualized ? estimateReadLineColumns(lines, expandedLongLines) : 0),
    [expandedLongLines, isVirtualized, lines],
  );
  const viewportRef = useRef<HTMLPreElement>(null);
  const virtualizer = useVirtualizer({
    count: isVirtualized ? lines.length : 0,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => READ_FIXED_LINE_HEIGHT_PX,
    initialRect: READ_VIRTUAL_FALLBACK_RECT,
    observeElementRect: observeReadViewportRect,
    overscan: READ_VIRTUAL_OVERSCAN,
    useFlushSync: false,
  });
  useEffect(() => {
    if (isVirtualized) {
      virtualizer.measure();
    }
  }, [isVirtualized, lines.length, node.key, virtualizer]);
  const fadeSignal = isVirtualized
    ? `v:${lines.length}:${preview.length}`
    : (hiddenTailCount > 0 ? `${renderedLines.length}:${preview.length}` : preview);
  // The row summary already shows the path; a metadata-only result needs no repeated title.
  const showHeader = Boolean(headerAction) || (showInput && !metadataSummary);
  const renderLine = (line: string, index: number, virtualStart?: number) => {
    const display = formatReadLinePreview(line, expandedLongLines.has(index));
    const isTruncated = display.omittedChars > 0;
    const isVirtualRow = virtualStart !== undefined;
    return (
      <span
        key={index}
        data-index={isVirtualRow ? index : undefined}
        data-line-truncated={isTruncated || undefined}
        style={isVirtualRow ? {
          position: 'absolute',
          top: 0,
          left: 0,
          transform: `translateY(${virtualStart}px)`,
          height: `${READ_FIXED_LINE_HEIGHT_PX}px`,
        } : undefined}
        className={cn(
          'ai-read-line flex min-h-[18px] w-max min-w-full items-baseline',
          isVirtualRow
            ? cn('[contain:layout_style]', index === 0 ? 'pr-12' : 'pr-3.5')
            : 'pr-3.5 first:pr-12',
        )}
      >
        <span className={cn('ai-read-line-number shrink-0', gutterWidthClass)} aria-hidden="true">{index + 1}</span>
        <span className="shrink-0">{display.text}</span>
        {isTruncated && (
          <button
            type="button"
            className="ai-read-line-expand ml-2 inline-flex h-[18px] shrink-0 items-center px-1.5 font-sans text-[11px] leading-none select-none"
            data-read-expand-line={index + 1}
            onClick={() => expandLongLine(index)}
          >
            {t('ai.workspace.tool.readExpandTruncatedLine', { count: display.omittedChars })}
          </button>
        )}
      </span>
    );
  };
  return (
    <div className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden" data-ai-tool-view="read">
      {showHeader && (
        <ToolSurfaceHeader title={label}>
          {headerAction}
        </ToolSurfaceHeader>
      )}
      <div className="ai-tool-content-region relative min-w-0" data-ai-copy-region>
        {showCopyActions && output && <AiToolCopyButton text={output} label={t('ai.workspace.tool.copyOutput')} className="top-1 right-3.5" />}
        {metadataSummary ? (
          <div className={cn('px-3.5 pb-3 text-xs text-muted-foreground', showHeader ? 'pt-1' : 'pt-3')} data-ai-read-metadata="">
            {metadataSummary}
          </div>
        ) : emptyNotice ? (
          <div className="px-3.5 pt-1 pb-3 text-xs text-muted-foreground" data-ai-read-empty="">
            {emptyNotice}
          </div>
        ) : (
          <>
            <pre
              ref={viewportRef}
              className={cn(AI_CONTENT_CODE_CLASS, 'ai-read-lines pr-0 whitespace-pre overscroll-x-contain', scrollable ? 'max-h-65 overflow-auto' : 'overflow-visible')}
              data-read-virtualized={isVirtualized ? 'true' : undefined}
              data-read-total-lines={isVirtualized ? lines.length : undefined}
              tabIndex={0}
            >
              {isVirtualized ? (
                <span
                  className="relative block w-max min-w-full"
                  style={{
                    height: `${virtualizer.getTotalSize()}px`,
                    minWidth: maxVirtualCols > 0
                      ? `calc(${gutterWidthPx}px + ${maxVirtualCols}ch + 28px)`
                      : undefined,
                  }}
                >
                  {virtualizer.getVirtualItems().map((virtualRow) => (
                    renderLine(lines[virtualRow.index] ?? '', virtualRow.index, virtualRow.start)
                  ))}
                </span>
              ) : (
                renderedLines.map((line, index) => renderLine(line, index))
              )}
            </pre>
            {scrollable && <AiNativeCodeFade viewportRef={viewportRef} text={fadeSignal} />}
          </>
        )}
      </div>
      {!metadataSummary && !emptyNotice && hiddenTailCount > 0 && (
        <div
          className="ai-read-pagination flex h-[26px] w-full items-center justify-between gap-2 px-3.5 font-sans text-xs"
          data-read-pagination=""
        >
          <button
            type="button"
            className="ai-read-pagination-main flex h-full min-w-0 flex-1 items-center text-left"
            onClick={() => setLineLimitState({ key: node.key, limit: Number.POSITIVE_INFINITY })}
          >
            {t('ai.workspace.tool.readShowAllRemaining', { count: hiddenTailCount })}
          </button>
          {hiddenTailCount > READ_EXPAND_STEP && (
            <button
              type="button"
              className="ai-read-pagination-step inline-flex h-5 shrink-0 items-center px-1.5 tabular-nums"
              aria-label={t('ai.workspace.tool.readShowMoreLines', { count: READ_EXPAND_STEP })}
              onClick={() => setLineLimitState((prev) => ({
                key: node.key,
                limit: (prev.key === node.key ? Math.max(prev.limit, initialLineLimit) : initialLineLimit) + READ_EXPAND_STEP,
              }))}
            >
              +{READ_EXPAND_STEP}
            </button>
          )}
        </div>
      )}
    </div>
  );
});

interface StructuredSearchMatch {
  readonly path: string;
  readonly displayPath: string;
  readonly line: number | null;
  readonly preview: string | null;
}

interface StructuredSearchPayload {
  readonly matches: readonly StructuredSearchMatch[];
  readonly truncated: boolean;
}

function stripSearchRootPrefix(path: string, rootPath: string | null): string {
  const cleanPath = formatDisplayLocalPath(path);
  if (!rootPath) return cleanPath;
  const cleanRoot = formatDisplayLocalPath(rootPath);
  const normalizedRoot = cleanRoot.replace(/[\\/]+$/u, '');
  if (!normalizedRoot || cleanPath === normalizedRoot) return cleanPath;
  if (cleanPath.startsWith(`${normalizedRoot}/`) || cleanPath.startsWith(`${normalizedRoot}\\`)) {
    return cleanPath.slice(normalizedRoot.length + 1);
  }
  return cleanPath;
}

function extractStructuredSearchPayload(output: unknown): StructuredSearchPayload | null {
  const record = asRecord(output);
  if (!record || !Array.isArray(record.matches)) return null;
  const rootPath = firstString(record, ['rootPath']);
  const matches: StructuredSearchMatch[] = [];
  for (const item of record.matches) {
    const entry = asRecord(item);
    const rawPath = firstString(entry, ['path']);
    if (!rawPath) continue;
    const path = formatDisplayLocalPath(rawPath);
    matches.push({
      path,
      displayPath: stripSearchRootPrefix(path, rootPath),
      line: firstNumber(entry, ['line']),
      preview: typeof entry?.preview === 'string' ? entry.preview : null,
    });
  }
  return {
    matches,
    truncated: record.truncated === true,
  };
}

function formatSearchMatchesText(record: UnknownRecord): string {
  const payload = extractStructuredSearchPayload(record);
  if (!payload || payload.matches.length === 0) return '';
  return payload.matches
    .map((match) => {
      const location = match.line !== null ? `${match.path}:${match.line}` : match.path;
      return match.preview !== null ? `${location}: ${match.preview}` : location;
    })
    .join('\n');
}

function renderHighlightedPreview(preview: string, query: string): ReactNode {
  const needle = query.trim();
  if (!needle || needle.length > 120) return preview;
  const lowerPreview = preview.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let matchIndex = lowerPreview.indexOf(lowerNeedle, cursor);
  if (matchIndex < 0) return preview;
  let key = 0;
  while (matchIndex >= 0 && key < 32) {
    if (matchIndex > cursor) {
      parts.push(preview.slice(cursor, matchIndex));
    }
    const end = matchIndex + needle.length;
    parts.push(
      <mark key={key} className="rounded-xs bg-primary/15 px-0.5 text-foreground">
        {preview.slice(matchIndex, end)}
      </mark>,
    );
    key += 1;
    cursor = end;
    matchIndex = lowerPreview.indexOf(lowerNeedle, cursor);
  }
  if (cursor < preview.length) {
    parts.push(preview.slice(cursor));
  }
  return parts;
}

function SearchSurface({ node, showCopyActions, showInput, scrollable, headerAction }: { node: ToolNode; showCopyActions: boolean; showInput: boolean; scrollable: boolean; headerAction?: ReactNode }) {
  const { t } = useI18n();
  const input = asRecord(node.input);
  const highlightQuery = firstString(input, ['query', 'pattern']) ?? '';
  const query = highlightQuery
    || (node.state === 'failed' || node.state === 'rejected' ? t('ai.workspace.tool.title.search') : node.summary || node.name);
  const structured = useMemo(() => extractStructuredSearchPayload(node.output), [node.output]);
  const output = outputText(node);
  const lines = structured ? [] : bounded(output).split('\n').filter(Boolean);
  return (
    <div className="ai-search-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden" data-ai-tool-view="search">
      {(showInput || Boolean(headerAction)) && (
        <ToolSurfaceHeader title={query} icon={SearchIcon}>
          {headerAction}
        </ToolSurfaceHeader>
      )}
      {structured ? (
        structured.matches.length === 0 ? (
          <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground" data-search-empty="">
            {t('ai.workspace.tool.searchNoMatches')}
          </div>
        ) : (
          <>
            <AiToolContentRegion text={showCopyActions && output ? output : undefined} label={t('ai.workspace.tool.copyOutput')}>
              <div
                className={cn(
                  'ai-search-results m-0 flex max-w-full flex-col divide-y divide-border/50',
                  scrollable ? 'max-h-65 overflow-auto' : 'overflow-visible',
                )}
                tabIndex={0}
              >
                {structured.matches.map((match, index) => (
                  <div
                    key={`${match.path}:${match.line ?? 'file'}:${index}`}
                    className="ai-search-result flex min-w-0 flex-col gap-0.5 px-3.5 py-1.5 first:pr-12"
                  >
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-0.5 font-sans text-xs">
                      <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                        {match.displayPath}
                      </span>
                      {match.line !== null && (
                        <span className="shrink-0 font-mono text-muted-foreground">:{match.line}</span>
                      )}
                    </div>
                    {match.preview !== null && (
                      <div className="min-w-0 font-mono text-xs text-muted-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {renderHighlightedPreview(bounded(match.preview), highlightQuery)}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </AiToolContentRegion>
            {structured.truncated && (
              <div
                className="border-t border-border/50 px-3.5 py-1.5 font-sans text-xs text-muted-foreground"
                data-search-truncated=""
              >
                {t('ai.workspace.tool.searchTruncated', { count: structured.matches.length })}
              </div>
            )}
          </>
        )
      ) : (
        <AiToolContentRegion text={showCopyActions ? output : undefined} label={t('ai.workspace.tool.copyOutput')}>
          <div className={cn('ai-search-results m-0 flex max-w-full flex-col gap-1 px-3.5 pt-1 pb-3', scrollable ? 'max-h-65 overflow-auto' : 'overflow-visible')} tabIndex={0}>
            {lines.map((line, index) => <div key={index} className="ai-search-result min-w-0 [overflow-wrap:anywhere]">{line}</div>)}
          </div>
        </AiToolContentRegion>
      )}
    </div>
  );
}

interface WebSource {
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
}

function webSources(value: unknown): readonly WebSource[] {
  const record = asRecord(value);
  const raw = Array.isArray(value) ? value : Array.isArray(record?.sources) ? record.sources : [];
  return raw.flatMap((item) => {
    const source = asRecord(item);
    const url = firstString(source, ['url', 'href', 'link']);
    if (!url) return [];
    return [{
      url,
      title: firstString(source, ['title', 'name']) ?? url,
      snippet: firstString(source, ['snippet', 'description', 'text']) ?? '',
    }];
  });
}

interface HttpProbePayload {
  readonly method: string | null;
  readonly url: string | null;
  readonly status: number | null;
  readonly contentType: string | null;
  readonly body: string | null;
  readonly bodyBytes: number | null;
  readonly truncated: boolean;
}

function extractHttpProbePayload(node: ToolNode): HttpProbePayload | null {
  if (node.name !== 'probe_http' && node.nativeName !== 'probe_http') return null;
  const input = asRecord(node.input);
  const output = asRecord(node.output);
  const rawMethod = firstString(output, ['method']) ?? firstString(input, ['method']);
  const method = rawMethod ? rawMethod.toUpperCase() : null;
  const port = firstNumber(input, ['port']);
  const path = firstString(input, ['path']);
  const derivedUrl = port !== null
    ? `http://127.0.0.1:${port}${path ? (path.startsWith('/') ? path : `/${path}`) : '/'}`
    : null;
  const url = firstString(output, ['url']) ?? firstString(input, ['url']) ?? derivedUrl;
  const status = firstNumber(output, ['status']);
  const rawContentType = firstString(output, ['contentType']);
  const contentType = rawContentType ? rawContentType.split(';')[0]?.trim() || null : null;
  const body = typeof output?.body === 'string' ? output.body : null;
  const bodyBytes = firstNumber(output, ['bodyBytes']);
  const truncated = output?.truncated === true;
  if (!method && !url && status === null && body === null) return null;
  return { method, url, status, contentType, body, bodyBytes, truncated };
}

function localizedHttpProbeSummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  const payload = extractHttpProbePayload(node);
  if (!payload) return null;
  const separator = t('ai.workspace.turnProcess.separator');
  const compactUrl = payload.url?.replace(/^http:\/\//iu, '') ?? null;
  const requestLabel = payload.method && compactUrl
    ? `${payload.method} ${compactUrl}`
    : compactUrl ?? payload.method;
  const statusLabel = payload.status !== null ? `HTTP ${payload.status}` : null;
  if (requestLabel && statusLabel) return `${requestLabel}${separator}${statusLabel}`;
  return requestLabel ?? statusLabel;
}

function httpStatusBadgeTone(status: number): string {
  if (status >= 500) return BADGE_TONES.rose;
  if (status >= 400) return BADGE_TONES.amber;
  if (status >= 200 && status < 300) return BADGE_TONES.emerald;
  return BADGE_TONES.sky;
}

function WebSurface({ node, showCopyActions, showInput, scrollable, headerAction }: { node: ToolNode; showCopyActions: boolean; showInput: boolean; scrollable: boolean; headerAction?: ReactNode }) {
  const { t } = useI18n();
  const input = asRecord(node.input);
  const sources = webSources(node.output);
  const url = firstString(input, ['url']);
  const answer = firstString(asRecord(node.output), ['answer', 'summary']);
  const diagnostic = node.error || node.summary || outputText(node);
  const timeoutKind = node.state === 'failed' && (node.name === 'probe_http' || node.nativeName === 'probe_http')
    ? httpProbeTimeoutKind(diagnostic) : null;
  const probePayload = !timeoutKind && node.state !== 'failed' && node.state !== 'rejected'
    ? extractHttpProbePayload(node)
    : null;
  if (probePayload) {
    const headerTitle = probePayload.method && probePayload.url
      ? `${probePayload.method} ${probePayload.url}`
      : probePayload.url ?? toolTitle(node, 'web', t);
    const bodyText = probePayload.body ?? '';
    const hasEmptyBody = probePayload.body === '';
    return (
      <div className="ai-web-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden" data-ai-tool-view="web">
        {(showInput || probePayload.status !== null || Boolean(probePayload.contentType) || Boolean(headerAction)) && (
          <ToolSurfaceHeader title={headerTitle} icon={GlobeIcon}>
            {probePayload.status !== null && (
              <Badge variant="secondary" size="sm" className={httpStatusBadgeTone(probePayload.status)}>
                {`HTTP ${probePayload.status}`}
              </Badge>
            )}
            {probePayload.contentType && (
              <Badge variant="outline" size="sm" className="font-normal text-muted-foreground">
                {probePayload.contentType}
              </Badge>
            )}
            {probePayload.bodyBytes !== null && probePayload.bodyBytes > 0 && (
              <span className="shrink-0 font-sans text-[11px] text-muted-foreground">
                {formatByteSize(probePayload.bodyBytes)}
              </span>
            )}
            {headerAction}
          </ToolSurfaceHeader>
        )}
        {hasEmptyBody ? (
          <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground" data-http-probe-empty="">
            {t('ai.workspace.tool.httpProbe.emptyBody')}
          </div>
        ) : (
          <AiToolContentRegion text={showCopyActions && bodyText ? bodyText : undefined} label={t('ai.workspace.tool.copyOutput')}>
            <div className={cn('ai-web-content min-w-0 max-w-full', scrollable ? 'max-h-65 overflow-auto' : 'overflow-visible')} tabIndex={0}>
              <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-detail-code ai-tool-text whitespace-pre-wrap break-words')}>
                {bounded(bodyText || outputText(node))}
              </pre>
            </div>
          </AiToolContentRegion>
        )}
        {probePayload.truncated && (
          <div
            className="border-t border-border/50 px-3.5 py-1.5 font-sans text-xs text-muted-foreground"
            data-http-probe-truncated=""
          >
            {t('ai.workspace.tool.httpProbe.truncated')}
          </div>
        )}
      </div>
    );
  }
  const label = url ?? (node.state === 'failed' || node.state === 'rejected'
    ? toolTitle(node, 'web', t) : node.summary || node.name);
  const output = timeoutKind ? diagnostic : outputText(node);
  return (
    <div className="ai-web-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden" data-ai-tool-view="web">
      {(showInput || Boolean(headerAction)) && (
        <ToolSurfaceHeader title={label} icon={GlobeIcon}>
          {headerAction}
        </ToolSurfaceHeader>
      )}
      <AiToolContentRegion text={showCopyActions ? output : undefined} label={t('ai.workspace.tool.copyOutput')}>
        <div className={cn('ai-web-content min-w-0 max-w-full', scrollable ? 'max-h-65 overflow-auto' : 'overflow-visible')} tabIndex={0}>
          {(timeoutKind || answer) && <p className="ai-web-answer m-0 px-3.5 pt-3 pb-1">{timeoutKind
            ? t(timeoutKind === 'ssh' ? 'ai.workspace.tool.httpProbe.sshTimeout' : 'ai.workspace.tool.httpProbe.httpTimeout')
            : answer}</p>}
          {sources.length > 0 ? (
            <div className="ai-web-sources flex min-w-0 flex-col p-2">
              {sources.map((source, index) => (
                <a key={`${source.url}:${index}`} href={source.url} target="_blank" rel="noreferrer" className="ai-web-source flex min-w-0 flex-col p-1.5">
                  <span className="min-w-0 truncate">{source.title}</span>
                  {source.snippet && <small className="min-w-0 truncate">{source.snippet}</small>}
                </a>
              ))}
            </div>
          ) : (
            <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-detail-code ai-tool-text whitespace-pre-wrap break-words')}>{bounded(timeoutKind ? diagnostic : outputText(node))}</pre>
          )}
        </div>
      </AiToolContentRegion>
    </div>
  );
}

interface DiffHunk {
  readonly oldStart?: number;
  readonly newStart?: number;
  readonly path: string;
  readonly lines: readonly DiffLine[];
  readonly exact: boolean;
  readonly lineNumbersKnown?: boolean;
}

interface DiffLine {
  readonly number?: number;
  readonly kind: 'context' | 'removed' | 'added';
  readonly text: string;
}

interface DiffModel {
  readonly hunks: readonly DiffHunk[];
  readonly totalsKnown: boolean;
}

function contentLines(text: string): readonly string[] {
  if (text === '') return [];
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
}

function lineTokens(text: string): readonly string[] {
  return text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

function textDiffLines(oldText: string | null, newText: string): Pick<DiffHunk, 'lines' | 'exact'> {
  if (oldText === null) {
    return { lines: contentLines(newText).map((text): DiffLine => ({ kind: 'added', text })), exact: true };
  }
  const oldTokens = lineTokens(oldText);
  const newTokens = lineTokens(newText);
  let prefix = 0;
  while (prefix < oldTokens.length && prefix < newTokens.length && oldTokens[prefix] === newTokens[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (suffix < oldTokens.length - prefix && suffix < newTokens.length - prefix
    && oldTokens[oldTokens.length - suffix - 1] === newTokens[newTokens.length - suffix - 1]) {
    suffix += 1;
  }
  const contextLine = (token: string): DiffLine => ({
    kind: 'context', text: token.endsWith('\n') ? token.slice(0, -1) : token,
  });
  const before = oldTokens.slice(0, prefix).map(contextLine);
  const after = suffix === 0 ? [] : oldTokens.slice(-suffix).map(contextLine);
  const oldMiddle = oldTokens.slice(prefix, oldTokens.length - suffix).join('');
  const newMiddle = newTokens.slice(prefix, newTokens.length - suffix).join('');
  const changes = oldMiddle.length + newMiddle.length > INLINE_DIFF_LIMIT
    ? undefined
    : diffLines(oldMiddle, newMiddle, { timeout: INLINE_DIFF_TIMEOUT_MS });
  const middle = changes?.flatMap((change): DiffLine[] => {
    const kind: DiffLine['kind'] = change.added ? 'added' : change.removed ? 'removed' : 'context';
    return contentLines(change.value).map((text) => ({ kind, text }));
  }) ?? [
    ...contentLines(oldMiddle).map((text): DiffLine => ({ kind: 'removed', text })),
    ...contentLines(newMiddle).map((text): DiffLine => ({ kind: 'added', text })),
  ];
  return { lines: [...before, ...middle, ...after], exact: changes !== undefined };
}

export interface ToolFileChangeEntry {
  readonly path: string;
  readonly added: number | null;
  readonly removed: number | null;
  readonly kind: 'modified' | 'deleted';
  readonly tool: ToolNode;
}

export function extractToolFileChanges(node: ToolNode): readonly ToolFileChangeEntry[] {
  if (node.state !== 'succeeded') return [];
  if (node.name === 'trash_file' || node.nativeName === 'trash_file') {
    const path = firstString(asRecord(node.input), ['path', 'file_path', 'filePath']);
    return path ? [{ path, added: null, removed: null, kind: 'deleted', tool: node }] : [];
  }
  const variant = classifyAiTool(node.name, node.nativeName);
  if (variant !== 'write' && variant !== 'edit') return [];
  const model = diffModel(node);
  if (model.hunks.length > 0) {
    const byPath = new Map<string, { added: number; removed: number; exact: boolean }>();
    for (const hunk of model.hunks) {
      let added = 0;
      let removed = 0;
      for (const line of hunk.lines) {
        if (line.kind === 'added') added += 1;
        if (line.kind === 'removed') removed += 1;
      }
      const existing = byPath.get(hunk.path);
      if (existing) {
        existing.added += added;
        existing.removed += removed;
        existing.exact = existing.exact && hunk.exact;
      } else {
        byPath.set(hunk.path, { added, removed, exact: hunk.exact && model.totalsKnown });
      }
    }
    return [...byPath.entries()].map(([path, counts]) => ({
      path,
      added: counts.exact ? counts.added : null,
      removed: counts.exact ? counts.removed : null,
      kind: 'modified',
      tool: node,
    }));
  }
  const path = toolFilePath(node);
  return path ? [{ path, added: null, removed: null, kind: 'modified', tool: node }] : [];
}

function diffStat(model: DiffModel): string | null {
  if (!model.totalsKnown || model.hunks.length === 0) return null;
  let added = 0;
  let removed = 0;
  for (const hunk of model.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'added') added += 1;
      if (line.kind === 'removed') removed += 1;
    }
  }
  return `+${added} -${removed}`;
}

function firstPath(values: unknown): string | null {
  if (!Array.isArray(values)) return null;
  for (const value of values) {
    const path = firstString(asRecord(value), ['path', 'file_path', 'filePath']);
    if (path) return path;
  }
  return null;
}

function toolFilePath(node: ToolNode): string | null {
  const input = asRecord(node.input);
  const output = asRecord(node.output);
  const raw = firstString(input, ['path', 'file_path', 'filePath'])
    ?? firstString(output, ['path', 'file_path', 'filePath'])
    ?? firstPath(input?.preconditions)
    ?? firstPath(output?.files);
  return raw ? stripWindowsVerbatimPath(raw) : null;
}

function structuredDiffHunks(node: ToolNode): readonly DiffHunk[] {
  const output = asRecord(node.output);
  const diffs = Array.isArray(output?.diffs) ? output.diffs : null;
  if (!diffs) return [];
  return diffs.flatMap((value) => {
    const hunk = asRecord(value);
    const path = firstString(hunk, ['path', 'file_path']);
    const oldText = hunk?.oldText ?? hunk?.old_string ?? hunk?.oldString ?? null;
    const newText = hunk?.newText ?? hunk?.new_string ?? hunk?.newString;
    return path && (oldText === null || typeof oldText === 'string') && typeof newText === 'string'
      ? [{ path, ...textDiffLines(oldText, newText) }]
      : [];
  });
}

function unifiedDiffHunks(node: ToolNode): readonly DiffHunk[] {
  const input = asRecord(node.input);
  const output = asRecord(node.output);
  const unifiedDiff = firstString(output, ['diff']) ?? firstString(input, ['patch']);
  if (!unifiedDiff || unifiedDiff.length > DETAIL_LIMIT) return [];
  try {
    const fallbackPath = toolFilePath(node);
    return parsePatch(unifiedDiff).flatMap((patch) => patch.hunks.map((hunk) => {
      return {
        path: fallbackPath ?? patch.newFileName ?? patch.oldFileName ?? node.name,
        exact: true,
        oldStart: hunk.oldStart,
        newStart: hunk.newStart,
        lines: hunk.lines.flatMap((line): DiffLine[] => {
          const kind = line.startsWith('-') ? 'removed' : line.startsWith('+') ? 'added'
            : line.startsWith(' ') ? 'context' : null;
          return kind ? [{ kind, text: line.slice(1) }] : [];
        }),
      };
    }));
  } catch {
    return [];
  }
}

function directDiffHunks(node: ToolNode): readonly DiffHunk[] {
  const input = asRecord(node.input);
  const path = toolFilePath(node);
  const oldText = input?.old_string ?? input?.oldString ?? input?.oldText ?? null;
  const newText = input?.new_string ?? input?.newString ?? input?.newText ?? input?.content;
  return path && (oldText === null || typeof oldText === 'string') && typeof newText === 'string'
    ? [{ path, ...textDiffLines(oldText, newText), ...(oldText === null ? {} : { lineNumbersKnown: false }) }]
    : [];
}

const diffModelCache = new WeakMap<ToolNode, DiffModel>();

function computeDiffModel(node: ToolNode): DiffModel {
  const structured = structuredDiffHunks(node);
  if (structured.length > 0) return { hunks: structured, totalsKnown: structured.every((hunk) => hunk.exact) };
  const unified = unifiedDiffHunks(node);
  if (unified.length > 0) return { hunks: unified, totalsKnown: true };
  const direct = directDiffHunks(node);
  const input = asRecord(node.input);
  const output = asRecord(node.output);
  const precondition = asRecord(input?.precondition);
  const replacesUnknownContent = output?.operation === 'replace'
    || typeof precondition?.sha256 === 'string';
  return { hunks: direct, totalsKnown: direct.length > 0 && direct.every((hunk) => hunk.exact) && !replacesUnknownContent };
}

function diffModel(node: ToolNode): DiffModel {
  const cached = diffModelCache.get(node);
  if (cached) return cached;
  const model = computeDiffModel(node);
  diffModelCache.set(node, model);
  return model;
}

export function toolDiffPreview(node: ToolNode): DiffModel | null {
  const variant = classifyAiTool(node.name, node.nativeName);
  if (variant !== 'write' && variant !== 'edit') return null;
  if (isUnexecutedRejectedTool(node)) return null;
  const diagnostic = failureOnly(node);
  if (diagnostic && !httpProbeTimeoutKind(diagnostic)) return null;
  const model = diffModel(node);
  return model.hunks.length > 0 ? model : null;
}

const MAX_FULL_DIFF_BASE_BYTES = 200_000;

function normalizePatchFileName(fileName: string | undefined): string | null {
  if (!fileName || fileName === '/dev/null') return null;
  return fileName.replace(/^[ab]\//, '');
}

export function applyToolEditToText(text: string, path: string, node: ToolNode): string | null {
  const input = asRecord(node.input);
  const output = asRecord(node.output);
  const unifiedDiff = firstString(output, ['diff']) ?? firstString(input, ['patch']);
  if (unifiedDiff) {
    try {
      const patches = parsePatch(unifiedDiff);
      const matched = patches.length === 1
        ? patches[0]
        : patches.find((patch) => (
          normalizePatchFileName(patch.newFileName) === path
          || normalizePatchFileName(patch.oldFileName) === path
        ));
      if (matched) {
        const patched = applyPatch(text, matched);
        if (patched !== false) return patched;
      }
    } catch {
      // Fall through to direct string replacement if patch parsing fails.
    }
  }
  const oldStr = firstString(input, ['old_string', 'oldString', 'oldText']);
  const newStr = firstString(input, ['new_string', 'newString', 'newText']);
  if (oldStr !== null && newStr !== null) {
    const idx = text.indexOf(oldStr);
    if (idx < 0) return null;
    return `${text.slice(0, idx)}${newStr}${text.slice(idx + oldStr.length)}`;
  }
  const content = firstString(input, ['content']);
  if (content !== null && classifyAiTool(node.name, node.nativeName) === 'write') {
    return content;
  }
  return null;
}

interface TurnFileDiffPreviewCacheEntry {
  readonly firstTool: ToolNode;
  readonly toolsLength: number;
  readonly baseText: string | null;
  readonly model: DiffModel | null;
}

const turnFileDiffPreviewCache = new WeakMap<ToolNode, Map<string, TurnFileDiffPreviewCacheEntry>>();

function computeTurnFileDiffPreview(
  path: string,
  tools: readonly ToolNode[],
  baseText?: string | null,
): DiffModel | null {
  if (typeof baseText === 'string' && baseText.length <= MAX_FULL_DIFF_BASE_BYTES && tools.length > 0) {
    let current: string | null = baseText;
    for (const tool of tools) {
      current = applyToolEditToText(current, path, tool);
      if (current === null) break;
    }
    if (current !== null && current !== baseText) {
      const diff = textDiffLines(baseText, current);
      if (diff.lines.length > 0) {
        return {
          hunks: [{ path, oldStart: 1, newStart: 1, ...diff }],
          totalsKnown: diff.exact,
        };
      }
    }
  }
  const collectedHunks: DiffHunk[] = [];
  let totalsKnown = true;
  for (const tool of tools) {
    const preview = toolDiffPreview(tool);
    if (!preview) continue;
    totalsKnown = totalsKnown && preview.totalsKnown;
    const matchingHunks = preview.hunks.filter((hunk) => hunk.path === path);
    collectedHunks.push(...(matchingHunks.length > 0 ? matchingHunks : preview.hunks));
  }
  if (collectedHunks.length === 0) return null;
  const hunks = collectedHunks.every((hunk) => typeof (hunk.newStart ?? hunk.oldStart) === 'number')
    ? [...collectedHunks].sort((a, b) => (a.newStart ?? a.oldStart ?? 0) - (b.newStart ?? b.oldStart ?? 0))
    : collectedHunks;
  return { hunks, totalsKnown };
}

export function buildTurnFileDiffPreview(
  path: string,
  tools: readonly ToolNode[],
  baseText?: string | null,
): DiffModel | null {
  if (tools.length === 0) return null;
  const normalizedBaseText = baseText ?? null;
  const lastTool = tools[tools.length - 1];
  const firstTool = tools[0];
  let byPath = turnFileDiffPreviewCache.get(lastTool);
  const cached = byPath?.get(path);
  if (
    cached
    && cached.firstTool === firstTool
    && cached.toolsLength === tools.length
    && cached.baseText === normalizedBaseText
  ) {
    return cached.model;
  }
  const model = computeTurnFileDiffPreview(path, tools, normalizedBaseText);
  if (!byPath) {
    byPath = new Map();
    turnFileDiffPreviewCache.set(lastTool, byPath);
  }
  byPath.set(path, {
    firstTool,
    toolsLength: tools.length,
    baseText: normalizedBaseText,
    model,
  });
  return model;
}

const DIFF_CONTEXT_RADIUS = 3;
const DIFF_MIN_FOLD_LINES = 4;
const DIFF_EXPAND_STEP = 10;

interface FoldRevealState {
  readonly top: number;
  readonly bottom: number;
  readonly all?: boolean;
}

type NumberedDiffLine = Omit<DiffLine, 'number'> & { readonly number: number | null };

type DiffRowItem =
  | { readonly type: 'line'; readonly line: NumberedDiffLine }
  | { readonly type: 'gap'; readonly hiddenCount: number }
  | {
    readonly type: 'fold';
    readonly id: string;
    readonly remainingCount: number;
    readonly canExpandDown: boolean;
    readonly canExpandUp: boolean;
  };

function foldSegmentLines(
  segmentKey: string,
  lines: readonly NumberedDiffLine[],
  foldReveals: Readonly<Record<string, FoldRevealState>>,
): readonly DiffRowItem[] {
  const hasChanges = lines.some((line) => line.kind !== 'context');
  if (!hasChanges || lines.length < DIFF_MIN_FOLD_LINES) {
    return lines.map((line) => ({ type: 'line', line }));
  }
  const visible = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].kind === 'context') continue;
    const start = Math.max(0, i - DIFF_CONTEXT_RADIUS);
    const end = Math.min(lines.length - 1, i + DIFF_CONTEXT_RADIUS);
    for (let j = start; j <= end; j += 1) visible[j] = true;
  }
  const rows: DiffRowItem[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    if (visible[cursor]) {
      rows.push({ type: 'line', line: lines[cursor] });
      cursor += 1;
      continue;
    }
    let end = cursor;
    while (end < lines.length && !visible[end]) end += 1;
    const hidden = lines.slice(cursor, end);
    const foldId = `${segmentKey}:${cursor}-${end}`;
    const reveal = foldReveals[foldId];
    if (hidden.length < DIFF_MIN_FOLD_LINES || reveal?.all) {
      for (const line of hidden) rows.push({ type: 'line', line });
      cursor = end;
      continue;
    }
    const topCount = Math.min(reveal?.top ?? 0, hidden.length);
    const bottomCount = Math.min(reveal?.bottom ?? 0, hidden.length - topCount);
    const remainingCount = hidden.length - topCount - bottomCount;
    for (let i = 0; i < topCount; i += 1) {
      rows.push({ type: 'line', line: hidden[i] });
    }
    if (remainingCount > 0) {
      rows.push({
        type: 'fold',
        id: foldId,
        remainingCount,
        canExpandDown: cursor > 0,
        canExpandUp: end < lines.length,
      });
    }
    for (let i = hidden.length - bottomCount; i < hidden.length; i += 1) {
      rows.push({ type: 'line', line: hidden[i] });
    }
    cursor = end;
  }
  return rows;
}

function buildDiffRows(
  fileKey: string,
  segments: readonly (readonly NumberedDiffLine[])[],
  foldReveals: Readonly<Record<string, FoldRevealState>>,
): readonly DiffRowItem[] {
  const rows: DiffRowItem[] = [];
  for (let segIndex = 0; segIndex < segments.length; segIndex += 1) {
    const segment = segments[segIndex];
    if (segIndex > 0 && segment.length > 0) {
      const previous = segments[segIndex - 1];
      const prevEnd = previous[previous.length - 1]?.number;
      const nextStart = segment[0]?.number;
      if (typeof prevEnd === 'number' && typeof nextStart === 'number' && nextStart > prevEnd + 1) {
        rows.push({ type: 'gap', hiddenCount: nextStart - prevEnd - 1 });
      }
    }
    rows.push(...foldSegmentLines(`${fileKey}:${segIndex}`, segment, foldReveals));
  }
  return rows;
}

const DIFF_TAIL_EXPAND_STEP = 200;
const DIFF_SYNC_HIGHLIGHT_ROW_LIMIT = 80;

interface GroupedDiffFile {
  readonly path: string;
  readonly exact: boolean;
  readonly added: number;
  readonly removed: number;
  readonly segments: readonly (readonly NumberedDiffLine[])[];
}

const DiffFileSection = memo(function DiffFileSection({
  hunk,
  index,
  filesCount,
  totalsKnown,
  foldContext,
  hideHeader,
  showInput,
  showCopyActions,
  copyText,
  scrollable,
  copyAction,
  headerAction,
  maxInitialRows,
  fillHeight = false,
}: {
  readonly hunk: GroupedDiffFile;
  readonly index: number;
  readonly filesCount: number;
  readonly totalsKnown: boolean;
  readonly foldContext: boolean;
  readonly hideHeader: boolean;
  readonly showInput: boolean;
  readonly showCopyActions: boolean;
  readonly copyText: string;
  readonly scrollable: boolean;
  readonly copyAction?: ReactNode;
  readonly headerAction?: ReactNode;
  readonly maxInitialRows?: number;
  readonly fillHeight?: boolean;
}) {
  const { t } = useI18n();
  const [foldReveals, setFoldReveals] = useState<Readonly<Record<string, FoldRevealState>>>(() => ({}));
  const [visibleRowLimit, setVisibleRowLimit] = useState<number>(() => maxInitialRows ?? Number.POSITIVE_INFINITY);
  const [highlightVersion, setHighlightVersion] = useState(0);

  const rows = useMemo(
    () => (foldContext
      ? buildDiffRows(`${hunk.path}:${index}`, hunk.segments, foldReveals)
      : hunk.segments.flatMap((segment) => segment.map((line): DiffRowItem => ({ type: 'line', line })))),
    [foldContext, foldReveals, hunk.path, hunk.segments, index],
  );

  const effectiveLimit = maxInitialRows !== undefined
    ? Math.max(visibleRowLimit, maxInitialRows)
    : Number.POSITIVE_INFINITY;
  const hiddenTailCount = rows.length > effectiveLimit ? rows.length - effectiveLimit : 0;
  const renderedRows = useMemo(
    () => (hiddenTailCount > 0 ? rows.slice(0, effectiveLimit) : rows),
    [effectiveLimit, hiddenTailCount, rows],
  );

  const language = useMemo(() => resolveDiffHighlightLanguage(hunk.path), [hunk.path]);
  const syncHighlight = renderedRows.length <= DIFF_SYNC_HIGHLIGHT_ROW_LIMIT;

  useEffect(() => {
    if (!language || syncHighlight) return;
    const lineTexts: string[] = [];
    for (const row of renderedRows) {
      if (row.type === 'line' && row.line.text.length > 0) {
        lineTexts.push(row.line.text);
      }
    }
    if (lineTexts.length === 0) return;
    return scheduleDiffLinesHighlight(language, lineTexts, () => {
      setHighlightVersion((version) => version + 1);
    });
  }, [language, renderedRows, syncHighlight]);

  // Read highlightVersion so memoized DiffCode lines re-check the cache after each chunk completes.
  void highlightVersion;

  return (
    <section className={cn('min-w-0 max-w-full', fillHeight ? 'flex min-h-0 flex-1 flex-col' : 'shrink-0')}>
      {(!hideHeader || filesCount > 1) && (
        <ToolSurfaceHeader title={hunk.path} className={showInput ? undefined : 'min-h-8'}>
          {hunk.exact && totalsKnown && <span className="ai-diff-counts shrink-0">
            <span data-diff-count="added">+{hunk.added}</span>{' '}
            <span data-diff-count="removed">-{hunk.removed}</span>
          </span>}
          {index === 0 && headerAction}
        </ToolSurfaceHeader>
      )}
      <AiToolContentRegion
        className={fillHeight ? 'flex min-h-0 flex-1 flex-col' : undefined}
        text={showCopyActions && index === 0 ? copyText : undefined}
        label={t('ai.workspace.tool.copyOutput')}
      >
        <ToolScrollArea
          className={cn('ai-diff-content min-w-0 max-w-full', fillHeight ? 'min-h-0 flex-1 max-h-none' : 'max-h-65')}
          viewportClassName={showInput ? TOOL_OUTPUT_FADE_CLASS : undefined}
          scrollable={scrollable}
        >
          {!hunk.exact && <div className="px-2.5 py-1 text-xs text-muted-foreground" data-diff-simplified>
            {t('ai.workspace.tool.diffSimplified')}
          </div>}
          <pre className="ai-diff-body m-0 min-w-0 max-w-full pt-px whitespace-pre" aria-label={hunk.path}>
            <code className="ai-diff-lines">
              {renderedRows.map((row, rowIndex) => {
                if (row.type === 'fold') {
                  const expandAll = () => setFoldReveals((prev) => ({
                    ...prev,
                    [row.id]: { top: 0, bottom: 0, all: true },
                  }));
                  const expandDown = () => setFoldReveals((prev) => {
                    const cur = prev[row.id] ?? { top: 0, bottom: 0 };
                    return { ...prev, [row.id]: { ...cur, top: cur.top + DIFF_EXPAND_STEP } };
                  });
                  const expandUp = () => setFoldReveals((prev) => {
                    const cur = prev[row.id] ?? { top: 0, bottom: 0 };
                    return { ...prev, [row.id]: { ...cur, bottom: cur.bottom + DIFF_EXPAND_STEP } };
                  });
                  const showStepper = row.remainingCount > DIFF_EXPAND_STEP && (row.canExpandDown || row.canExpandUp);
                  const GutterIcon = row.canExpandDown && row.canExpandUp
                    ? ChevronsUpDownIcon
                    : row.canExpandUp
                      ? ChevronUpIcon
                      : ChevronDownIcon;
                  return (
                    <span key={row.id} data-diff="fold" className="ai-diff-fold-row">
                      <span
                        className="ai-diff-fold-gutter"
                        aria-hidden="true"
                        onClick={expandAll}
                      >
                        <GutterIcon className="inline-block size-3 align-[-2px]" />
                      </span>
                      <span className="ai-diff-fold-cell table-cell align-middle">
                        <span className="ai-diff-fold-bar flex h-[26px] w-full items-center justify-between gap-2">
                          <button
                            type="button"
                            className="ai-diff-fold-main flex h-full min-w-0 flex-1 items-center px-3 text-left"
                            onClick={expandAll}
                          >
                            {t('ai.workspace.tool.diffExpandLines', { count: row.remainingCount })}
                          </button>
                          {showStepper && (
                            <span className="ai-diff-fold-steps flex shrink-0 items-center gap-0.5 pr-3.5">
                              {row.canExpandDown && (
                                <button
                                  type="button"
                                  className="ai-diff-fold-step inline-flex h-5 items-center gap-0.5 px-1.5 tabular-nums"
                                  aria-label={t('ai.workspace.tool.diffExpandDown', { count: DIFF_EXPAND_STEP })}
                                  onClick={expandDown}
                                >
                                  <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
                                  <span>+{DIFF_EXPAND_STEP}</span>
                                </button>
                              )}
                              {row.canExpandUp && (
                                <button
                                  type="button"
                                  className="ai-diff-fold-step inline-flex h-5 items-center gap-0.5 px-1.5 tabular-nums"
                                  aria-label={t('ai.workspace.tool.diffExpandUp', { count: DIFF_EXPAND_STEP })}
                                  onClick={expandUp}
                                >
                                  <ChevronUpIcon className="size-3 shrink-0" aria-hidden="true" />
                                  <span>+{DIFF_EXPAND_STEP}</span>
                                </button>
                              )}
                            </span>
                          )}
                        </span>
                      </span>
                    </span>
                  );
                }
                if (row.type === 'gap') {
                  return (
                    <span key={`gap:${rowIndex}`} data-diff="gap" className="ai-diff-gap-row">
                      <span className="ai-diff-fold-gutter" aria-hidden="true">⋯</span>
                      <span className="ai-diff-gap-cell table-cell align-middle">
                        <span className="ai-diff-fold-bar flex h-6 w-full items-center px-3">
                          {t('ai.workspace.tool.diffOmittedLines', { count: row.hiddenCount })}
                        </span>
                      </span>
                    </span>
                  );
                }
                const highlightedHtml = language
                  ? (syncHighlight
                      ? highlightDiffLineSync(language, row.line.text)
                      : getCachedDiffLineHtml(language, row.line.text) ?? null)
                  : null;
                return (
                  <span key={`${row.line.kind}:${row.line.number ?? 'x'}:${rowIndex}`} data-diff={row.line.kind}>
                    <span className="ai-diff-line-number" aria-hidden="true">
                      {row.line.number ?? (row.line.kind === 'removed' ? '-' : row.line.kind === 'added' ? '+' : '\u00a0')}
                    </span>
                    <DiffCode text={row.line.text} highlightedHtml={highlightedHtml} />
                  </span>
                );
              })}
              {hiddenTailCount > 0 && (
                <span key="tail-pagination" data-diff="fold" data-diff-pagination="" className="ai-diff-fold-row">
                  <span
                    className="ai-diff-fold-gutter"
                    aria-hidden="true"
                    onClick={() => setVisibleRowLimit(Number.POSITIVE_INFINITY)}
                  >
                    <ChevronDownIcon className="inline-block size-3 align-[-2px]" />
                  </span>
                  <span className="ai-diff-fold-cell table-cell align-middle">
                    <span className="ai-diff-fold-bar flex h-[26px] w-full items-center justify-between gap-2">
                      <button
                        type="button"
                        className="ai-diff-fold-main flex h-full min-w-0 flex-1 items-center px-3 text-left"
                        onClick={() => setVisibleRowLimit(Number.POSITIVE_INFINITY)}
                      >
                        {t('ai.workspace.tool.diffShowAllRemaining', { count: hiddenTailCount })}
                      </button>
                      {hiddenTailCount > DIFF_TAIL_EXPAND_STEP && (
                        <span className="ai-diff-fold-steps flex shrink-0 items-center gap-0.5 pr-3.5">
                          <button
                            type="button"
                            className="ai-diff-fold-step inline-flex h-5 items-center gap-0.5 px-1.5 tabular-nums"
                            aria-label={t('ai.workspace.tool.diffShowMoreLines', { count: DIFF_TAIL_EXPAND_STEP })}
                            onClick={() => setVisibleRowLimit((prev) => (
                              (Number.isFinite(prev) ? prev : effectiveLimit) + DIFF_TAIL_EXPAND_STEP
                            ))}
                          >
                            <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
                            <span>+{DIFF_TAIL_EXPAND_STEP}</span>
                          </button>
                        </span>
                      )}
                    </span>
                  </span>
                </span>
              )}
            </code>
          </pre>
        </ToolScrollArea>
        {index === 0 && copyAction}
      </AiToolContentRegion>
    </section>
  );
});

function buildGroupedDiffFiles(model: DiffModel): readonly GroupedDiffFile[] {
  const hunks = model.hunks.map((hunk) => {
    if (hunk.lineNumbersKnown === false) {
      return {
        ...hunk,
        lines: hunk.lines.map((line): NumberedDiffLine => ({ ...line, number: null })),
      };
    }
    let oldNumber = hunk.oldStart ?? 1;
    let newNumber = hunk.newStart ?? 1;
    return {
      ...hunk,
      lines: hunk.lines.map((line): NumberedDiffLine => {
        const number = line.kind === 'removed' ? oldNumber : newNumber;
        if (line.kind !== 'added') oldNumber += 1;
        if (line.kind !== 'removed') newNumber += 1;
        return { ...line, number };
      }),
    };
  });
  const grouped = new Map<string, {
    path: string;
    exact: boolean;
    added: number;
    removed: number;
    segments: (readonly NumberedDiffLine[])[];
  }>();
  for (const hunk of hunks) {
    const added = hunk.lines.filter((line) => line.kind === 'added').length;
    const removed = hunk.lines.filter((line) => line.kind === 'removed').length;
    const previous = grouped.get(hunk.path);
    if (previous) {
      previous.exact = previous.exact && hunk.exact;
      previous.added += added;
      previous.removed += removed;
      previous.segments.push(hunk.lines);
    } else {
      grouped.set(hunk.path, {
        path: hunk.path,
        exact: hunk.exact,
        added,
        removed,
        segments: [hunk.lines],
      });
    }
  }
  return [...grouped.values()];
}

const UNIFIED_HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export interface AiUnifiedDiffSummary {
  readonly model: DiffModel;
  readonly addedCount: number;
  readonly removedCount: number;
}

export function parseUnifiedDiffModel(path: string, unifiedDiff: string): AiUnifiedDiffSummary {
  const rawLines = unifiedDiff.replace(/\r\n/g, '\n').split('\n');
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  const hunks: DiffHunk[] = [];
  let currentLines: DiffLine[] = [];
  let currentOldStart = 1;
  let currentNewStart = 1;
  let hasHunk = false;
  let addedCount = 0;
  let removedCount = 0;

  const flushHunk = () => {
    if (currentLines.length === 0) return;
    hunks.push({
      path,
      exact: true,
      oldStart: currentOldStart,
      newStart: currentNewStart,
      lines: currentLines,
    });
    currentLines = [];
  };

  for (const raw of rawLines) {
    const hunkMatch = UNIFIED_HUNK_HEADER_RE.exec(raw);
    if (hunkMatch) {
      flushHunk();
      currentOldStart = Number.parseInt(hunkMatch[1], 10);
      currentNewStart = Number.parseInt(hunkMatch[2], 10);
      hasHunk = true;
      continue;
    }
    if (raw.startsWith('\\ ')) {
      continue;
    }
    if (
      !hasHunk
      && (
        raw.startsWith('--- ')
        || raw.startsWith('+++ ')
        || raw.startsWith('diff --git ')
        || raw.startsWith('index ')
      )
    ) {
      continue;
    }
    if (!hasHunk && raw === '') {
      continue;
    }
    hasHunk = true;
    if (raw.startsWith('+')) {
      addedCount += 1;
      currentLines.push({ kind: 'added', text: raw.slice(1) });
    } else if (raw.startsWith('-')) {
      removedCount += 1;
      currentLines.push({ kind: 'removed', text: raw.slice(1) });
    } else if (raw.startsWith(' ')) {
      currentLines.push({ kind: 'context', text: raw.slice(1) });
    } else {
      currentLines.push({ kind: 'context', text: raw });
    }
  }
  flushHunk();

  return {
    model: { hunks, totalsKnown: true },
    addedCount,
    removedCount,
  };
}

export const AiDiffModelView = memo(function AiDiffModelView({
  model,
  foldContext = true,
  scrollable = true,
  maxInitialRows,
  className,
  testId,
}: {
  readonly model: DiffModel;
  readonly foldContext?: boolean;
  readonly scrollable?: boolean;
  readonly maxInitialRows?: number;
  readonly className?: string;
  readonly testId?: string;
}) {
  const files = useMemo(() => buildGroupedDiffFiles(model), [model]);
  if (files.length === 0) return null;
  return (
    <div
      className={cn(
        'ai-diff-block flex min-w-0 flex-col gap-px overflow-hidden w-full max-w-full',
        scrollable && 'min-h-0 flex-1',
        className,
      )}
      data-ai-tool-view="diff"
      data-embedded=""
      data-testid={testId}
    >
      {files.map((hunk, index) => (
        <DiffFileSection
          key={`${hunk.path}:${index}`}
          hunk={hunk}
          index={index}
          filesCount={files.length}
          totalsKnown={model.totalsKnown}
          foldContext={foldContext}
          hideHeader
          showInput={false}
          showCopyActions={false}
          copyText=""
          scrollable={scrollable}
          maxInitialRows={maxInitialRows}
          fillHeight={scrollable}
        />
      ))}
    </div>
  );
});

const DiffSurface = memo(function DiffSurface({
  node,
  compact,
  model,
  showCopyActions,
  scrollable,
  copyAction,
  showInput,
  hideHeader = false,
  foldContext = false,
  maxInitialRows,
  headerAction,
}: {
  node: ToolNode;
  compact: boolean;
  model?: DiffModel;
  showCopyActions: boolean;
  scrollable: boolean;
  copyAction?: ReactNode;
  showInput: boolean;
  hideHeader?: boolean;
  foldContext?: boolean;
  maxInitialRows?: number;
  headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const currentModel = useMemo(() => model ?? diffModel(node), [model, node]);
  const files = useMemo(() => buildGroupedDiffFiles(currentModel), [currentModel]);
  const copyText = useMemo(
    () => firstString(asRecord(node.output), ['diff', 'patch', 'unified_diff'])
      ?? firstString(asRecord(node.input), ['patch', 'diff'])
      ?? outputText(node),
    [node],
  );
  if (currentModel.hunks.length === 0) {
    if (node.output === null && (node.state === 'preparing' || node.state === 'running')) {
      const pendingPath = toolFilePath(node);
      const hasPendingHeader = !hideHeader && (Boolean(pendingPath) || Boolean(headerAction));
      return (
        <div
          className={cn(
            'ai-diff-block flex min-w-0 flex-col gap-px overflow-hidden',
            hideHeader ? 'w-full max-w-full' : 'my-1 ml-1 max-w-[calc(100%-4px)]',
          )}
          data-ai-tool-view="diff"
          data-embedded={hideHeader || undefined}
        >
          <section className="min-w-0 max-w-full shrink-0">
            {hasPendingHeader && (
              <ToolSurfaceHeader title={pendingPath ?? node.name} className={showInput ? undefined : 'min-h-8'}>
                {headerAction}
              </ToolSurfaceHeader>
            )}
            <div className={cn(hasPendingHeader ? 'px-3.5 pt-1 pb-3' : 'px-3.5 py-2.5', 'text-xs text-muted-foreground')} data-diff-pending="">
              {t(node.state === 'preparing' ? 'ai.workspace.tool.preparing' : 'ai.workspace.tool.running')}
            </div>
          </section>
        </div>
      );
    }
    return <IoSurface node={node} compact={compact} showCopyActions={showCopyActions} scrollable={scrollable} showInput={showInput} headerAction={headerAction} />;
  }
  return (
    <div
      className={cn(
        'ai-diff-block flex min-w-0 flex-col gap-px overflow-hidden',
        hideHeader ? 'w-full max-w-full' : 'my-1 ml-1 max-w-[calc(100%-4px)]',
      )}
      data-ai-tool-view="diff"
      data-embedded={hideHeader || undefined}
    >
      {files.map((hunk, index) => (
        <DiffFileSection
          key={`${hunk.path}:${index}`}
          hunk={hunk}
          index={index}
          filesCount={files.length}
          totalsKnown={currentModel.totalsKnown}
          foldContext={foldContext}
          hideHeader={hideHeader}
          showInput={showInput}
          showCopyActions={showCopyActions}
          copyText={copyText}
          scrollable={scrollable}
          copyAction={copyAction}
          headerAction={headerAction}
          maxInitialRows={maxInitialRows}
        />
      ))}
    </div>
  );
});

const DiffCode = memo(function DiffCode({
  text,
  highlightedHtml,
}: {
  readonly text: string;
  readonly highlightedHtml: string | null;
}) {
  // Only highlight.js-generated, escaped markup is inserted; unknown or pending lines stay plain text.
  return highlightedHtml === null
    ? <span className="ai-diff-code table-cell px-3">{text || '\u00a0'}</span>
    : <span className="ai-diff-code table-cell px-3" dangerouslySetInnerHTML={{ __html: highlightedHtml || '&nbsp;' }} />;
});

function CodeSurface({ node, showCopyActions, scrollable, showInput, headerAction }: { node: ToolNode; showCopyActions: boolean; scrollable: boolean; showInput: boolean; headerAction?: ReactNode }) {
  const { t } = useI18n();
  const input = asRecord(node.input);
  const code = firstString(input, ['code', 'program', 'script']) ?? formatToolValue(node.input);
  const language = firstString(input, ['language', 'lang']) ?? 'code';
  const output = outputText(node);
  const exitCode = node.state === 'succeeded' || node.state === 'failed'
    ? firstNumber(asRecord(node.output), ['exitCode', 'exit_code']) : null;
  const hasFailedExit = exitCode !== null && exitCode !== 0;
  const succeeded = node.state === 'succeeded' && !hasFailedExit;
  const failed = hasFailedExit || node.state === 'failed' || node.state === 'rejected';
  const outputLabel = t('ai.workspace.tool.outputLabel');
  return (
    <div className="ai-code-block ai-tool-code-block relative my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden" data-ai-tool-view="code">
      {showInput ? <>
        <ToolSurfaceHeader title={language} titleClassName="ai-code-block-language">
          {headerAction}
        </ToolSurfaceHeader>
        <AiToolContentRegion text={showCopyActions ? code : undefined} label={t('ai.workspace.tool.copyInput')} showCopiedTooltip={false}>
          <ToolScrollArea className="ai-code-content max-h-65 min-w-0 max-w-full" viewportClassName={TOOL_OUTPUT_FADE_CLASS} scrollable={scrollable} label={language}>
            <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-code-block-pre ai-tool-text whitespace-pre-wrap [overflow-wrap:anywhere]')}><code>{bounded(code)}</code></pre>
          </ToolScrollArea>
        </AiToolContentRegion>
      </> : headerAction ? (
        <ToolSurfaceHeader title={outputLabel}>
          {headerAction}
        </ToolSurfaceHeader>
      ) : null}
      {node.output !== null && (
        <div className={cn('ai-io-section min-w-0', showInput && 'mt-2')}>
          <AiToolContentRegion text={showCopyActions ? output : undefined} label={t('ai.workspace.tool.copyOutput')} showCopiedTooltip={!showInput}>
            <ToolScrollArea className="ai-code-output max-h-65 min-w-0 max-w-full" viewportClassName={showInput ? TOOL_OUTPUT_FADE_CLASS : undefined} scrollable={scrollable} label={outputLabel}>
              <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-io-text whitespace-pre-wrap [overflow-wrap:anywhere]')}>{bounded(output)}</pre>
            </ToolScrollArea>
          </AiToolContentRegion>
        </div>
      )}
      {showInput && (
        <ToolExecutionFooter className="ai-code-footer" succeeded={succeeded}>
          <span className={cn(failed && 'text-destructive')}>
            {hasFailedExit ? t('ai.workspace.tool.exitCode', { code: exitCode })
              : t(succeeded ? 'ai.workspace.tool.execution.succeeded' : `ai.workspace.tool.${node.state}`)}
          </span>
        </ToolExecutionFooter>
      )}
    </div>
  );
}

export function AiToolTextSection({ title, text, copyText, copyLabel, scrollable = true, showHeader = true }: {
  readonly title: string;
  readonly text: string;
  readonly copyText?: string;
  readonly copyLabel?: string;
  readonly scrollable?: boolean;
  readonly showHeader?: boolean;
}) {
  return (
    <div className="ai-io-section min-w-0 shrink-0 overflow-hidden">
      {showHeader && <ToolSurfaceHeader title={title} titleClassName="ai-io-label" />}
      <AiToolContentRegion text={copyText} label={copyLabel}>
        <ToolScrollArea className="ai-io-input max-h-65 min-w-0 max-w-full" scrollable={scrollable} label={title}>
          <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-io-text whitespace-pre-wrap [overflow-wrap:anywhere]')}>{text}</pre>
        </ToolScrollArea>
      </AiToolContentRegion>
    </div>
  );
}

type PlanStepStatus = 'completed' | 'inProgress' | 'pending' | 'blocked' | 'failed';

interface PlanSurfaceStep {
  readonly id: string;
  readonly title: string;
  readonly detail: string | null;
  readonly status: PlanStepStatus;
}

const PLAN_STATUS_ORDER: readonly PlanStepStatus[] = [
  'completed',
  'inProgress',
  'pending',
  'blocked',
  'failed',
];

function normalizePlanStepStatus(value: unknown): PlanStepStatus {
  if (value === 'in_progress' || value === 'inProgress') return 'inProgress';
  if (value === 'completed' || value === 'blocked' || value === 'failed') return value;
  return 'pending';
}

function PlanStepStatusIcon({ status }: { readonly status: PlanStepStatus }) {
  switch (status) {
    case 'completed':
      return <CheckCircle2Icon data-status="completed" />;
    case 'inProgress':
      return <LoaderCircleIcon data-status="inProgress" />;
    case 'blocked':
    case 'failed':
      return <OctagonAlertIcon data-status={status} />;
    case 'pending':
      return <CircleDashedIcon data-status="pending" />;
  }
}

function extractPlanSurfaceData(node: ToolNode): {
  readonly explanation: string | null;
  readonly steps: readonly PlanSurfaceStep[];
  readonly counts: Readonly<Record<PlanStepStatus, number>>;
  readonly planVersion: number | null;
} {
  const input = asRecord(node.input);
  const output = asRecord(node.output);
  const explanation = firstString(input, ['explanation'])?.trim() || null;
  const rawSteps = Array.isArray(input?.steps) && input.steps.length > 0
    ? input.steps
    : Array.isArray(output?.steps) && output.steps.length > 0
      ? output.steps
      : [];
  const steps: PlanSurfaceStep[] = rawSteps.flatMap((rawStep, index) => {
    const step = asRecord(rawStep);
    const title = firstString(step, ['title', 'step', 'id']);
    if (!title) return [];
    const detail = firstString(step, ['detail', 'description'])?.trim() || null;
    const id = firstString(step, ['id']) ?? `step-${index}`;
    return [{ id, title, detail, status: normalizePlanStepStatus(step?.status) }];
  });

  const outputCounts = asRecord(output?.counts);
  const counts: Record<PlanStepStatus, number> = {
    completed: 0,
    inProgress: 0,
    pending: 0,
    blocked: 0,
    failed: 0,
  };
  if (outputCounts) {
    counts.completed = firstNumber(outputCounts, ['completed']) ?? 0;
    counts.inProgress = firstNumber(outputCounts, ['inProgress', 'in_progress']) ?? 0;
    counts.pending = firstNumber(outputCounts, ['pending']) ?? 0;
    counts.blocked = firstNumber(outputCounts, ['blocked']) ?? 0;
    counts.failed = firstNumber(outputCounts, ['failed']) ?? 0;
  } else {
    for (const step of steps) {
      counts[step.status] += 1;
    }
  }
  const planVersion = firstNumber(output, ['planVersion', 'version']);
  return { explanation, steps, counts, planVersion };
}

function PlanSurface({ node, compact, showCopyActions, scrollable, showInput, headerAction }: {
  readonly node: ToolNode;
  readonly compact: boolean;
  readonly showCopyActions: boolean;
  readonly scrollable: boolean;
  readonly showInput: boolean;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const { explanation, steps, counts, planVersion } = useMemo(() => extractPlanSurfaceData(node), [node]);
  const progressParts = PLAN_STATUS_ORDER.flatMap((status) => (
    counts[status] > 0 ? [t(`ai.workspace.tasks.${status}`, { count: counts[status] })] : []
  ));
  const progressText = progressParts.join(t('ai.workspace.turnProcess.separator'));
  const hasStructuredContent = Boolean(explanation || steps.length > 0 || progressText);
  if (node.state === 'failed' || node.state === 'rejected' || !hasStructuredContent) {
    return <IoSurface node={node} compact={compact} showCopyActions={showCopyActions} scrollable={scrollable} showInput={showInput} headerAction={headerAction} />;
  }

  const copyLines: string[] = [];
  if (explanation) copyLines.push(explanation);
  for (const step of steps) {
    const statusLabel = t(`ai.workspace.tasks.status.${step.status}`);
    copyLines.push(`- [${statusLabel}] ${step.title}`);
    if (step.detail) copyLines.push(`  ${step.detail}`);
  }
  if (copyLines.length === 0 && progressText) copyLines.push(progressText);
  const copyText = copyLines.join('\n');

  return (
    <div className="ai-plan-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden" data-ai-tool-view="plan">
      <ToolSurfaceHeader
        title={(
          <span className="inline-flex min-w-0 items-baseline gap-1.5">
            <span className="truncate">{progressText || t('ai.workspace.tasks.title')}</span>
            {planVersion !== null && (
              <span className="ai-plan-version shrink-0 text-[11px] tabular-nums">
                v{planVersion}
              </span>
            )}
          </span>
        )}
        copyText={showCopyActions && copyText ? copyText : undefined}
        copyLabel={t('ai.workspace.tool.copyOutput')}
      >
        {headerAction}
      </ToolSurfaceHeader>
      {(explanation || steps.length > 0) && (
        <ToolScrollArea
          className="ai-plan-content max-h-65 min-w-0 max-w-full"
          contentClassName="flex min-w-0 flex-col gap-2 px-3.5 pt-1 pb-3"
          viewportClassName={TOOL_OUTPUT_FADE_CLASS}
          scrollable={scrollable}
          horizontal={false}
          label={t('ai.workspace.tasks.title')}
        >
          {explanation && (
            <p className="ai-plan-explanation m-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-xs leading-5">
              {explanation}
            </p>
          )}
          {steps.length > 0 && (
            <ul className="ai-plan-steps m-0 flex list-none flex-col gap-1.5 p-0">
              {steps.map((step) => (
                <li
                  key={step.id}
                  className="ai-plan-step flex min-w-0 items-start gap-1"
                  data-status={step.status}
                >
                  <span className="ai-plan-step-status mt-0.5 grid size-4 shrink-0 place-items-center" aria-hidden="true">
                    <PlanStepStatusIcon status={step.status} />
                  </span>
                  <span className="sr-only">{t(`ai.workspace.tasks.status.${step.status}`)}: </span>
                  <div className="min-w-0 flex-1">
                    <div className="ai-plan-step-title [overflow-wrap:anywhere] text-xs leading-5">
                      {step.title}
                    </div>
                    {step.detail && (
                      <div className="ai-plan-step-detail mt-0.5 whitespace-pre-wrap [overflow-wrap:anywhere] text-[11px] leading-4">
                        {step.detail}
                      </div>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </ToolScrollArea>
      )}
    </div>
  );
}

function formatGenericInputEntries(input: unknown): ReadonlyArray<readonly [string, string]> | null {
  const record = asRecord(input);
  if (!record) return null;
  const entries = Object.entries(record)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => [key, formatMcpArgValue(value)] as const);
  return entries.length > 0 ? entries : null;
}

function IoSurface({ node, showCopyActions, scrollable, showInput = true, headerAction }: {
  node: ToolNode;
  compact: boolean;
  showCopyActions: boolean;
  scrollable: boolean;
  showInput?: boolean;
  headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const inputEntries = showInput ? formatGenericInputEntries(node.input) : null;
  const rawInput = showInput && !inputEntries ? bounded(formatToolValue(node.input)) : '';
  const hasInput = Boolean(inputEntries || rawInput);
  const output = bounded(outputText(node));
  if (!hasInput && !output && !headerAction) return null;
  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="generic"
    >
      {headerAction && (
        <ToolSurfaceHeader title={toolTitle(node, classifyAiTool(node.name, node.nativeName), t)}>
          {headerAction}
        </ToolSurfaceHeader>
      )}
      {inputEntries && (
        <AiToolContentRegion text={showCopyActions ? formatToolValue(node.input) : undefined} label={t('ai.workspace.tool.copyInput')}>
          <ToolScrollArea className="ai-io-input max-h-65 min-w-0 max-w-full" scrollable={scrollable} label={t('ai.workspace.tool.inputLabel')}>
            <div className="flex min-w-0 flex-col gap-1 px-3.5 py-2 font-sans text-xs">
              {inputEntries.map(([key, value]) => (
                <div key={key} className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="shrink-0 text-muted-foreground">{key}</span>
                  <span className="ai-io-text min-w-0 whitespace-pre-wrap font-mono text-foreground [overflow-wrap:anywhere]">{bounded(value)}</span>
                </div>
              ))}
            </div>
          </ToolScrollArea>
        </AiToolContentRegion>
      )}
      {rawInput && (
        <AiToolContentRegion text={showCopyActions ? formatToolValue(node.input) : undefined} label={t('ai.workspace.tool.copyInput')}>
          <ToolScrollArea className="ai-io-input max-h-65 min-w-0 max-w-full" scrollable={scrollable} label={t('ai.workspace.tool.inputLabel')}>
            <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-io-text whitespace-pre-wrap [overflow-wrap:anywhere]')}>
              {rawInput}
            </pre>
          </ToolScrollArea>
        </AiToolContentRegion>
      )}
      {output && (
        <div className={cn('min-w-0', hasInput && 'border-t border-border/50')}>
          <AiToolContentRegion text={showCopyActions ? outputText(node) : undefined} label={t('ai.workspace.tool.copyOutput')}>
            <ToolScrollArea className="ai-io-output max-h-65 min-w-0 max-w-full" scrollable={scrollable} label={t('ai.workspace.tool.outputLabel')}>
              <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-io-text whitespace-pre-wrap [overflow-wrap:anywhere]')} data-error={node.state === 'failed' || undefined}>
                {output}
              </pre>
            </ToolScrollArea>
          </AiToolContentRegion>
        </div>
      )}
    </div>
  );
}

type AppInspectResource = 'profiles' | 'terminals' | 'portForwards' | 'sessions' | 'aiProviders';

interface AppInspectPayload {
  readonly resource: AppInspectResource | (string & {});
  readonly items: readonly UnknownRecord[];
  readonly total: number | null;
}

const APP_INSPECT_AUTH_LABEL_KEYS: Readonly<Record<string, LocaleKey>> = {
  auto: 'ai.workspace.tool.appInspect.auth.auto',
  password: 'ai.workspace.tool.appInspect.auth.password',
  privatekey: 'ai.workspace.tool.appInspect.auth.privateKey',
  private_key: 'ai.workspace.tool.appInspect.auth.privateKey',
  key: 'ai.workspace.tool.appInspect.auth.privateKey',
  agent: 'ai.workspace.tool.appInspect.auth.agent',
  keyboardinteractive: 'ai.workspace.tool.appInspect.auth.keyboardInteractive',
  keyboard_interactive: 'ai.workspace.tool.appInspect.auth.keyboardInteractive',
  certificate: 'ai.workspace.tool.appInspect.auth.certificate',
};

const APP_INSPECT_TERMINAL_KIND_KEYS: Readonly<Record<string, LocaleKey>> = {
  ssh: 'ai.workspace.tool.appInspect.terminalKind.ssh',
  remote: 'ai.workspace.tool.appInspect.terminalKind.remote',
  local: 'ai.workspace.tool.appInspect.terminalKind.local',
  sandbox: 'ai.workspace.tool.appInspect.terminalKind.sandbox',
};

const APP_INSPECT_TERMINAL_STATUS_KEYS: Readonly<Record<string, LocaleKey>> = {
  connected: 'ai.workspace.tool.appInspect.terminalStatus.connected',
  connecting: 'ai.workspace.tool.appInspect.terminalStatus.connecting',
  disconnected: 'ai.workspace.tool.appInspect.terminalStatus.disconnected',
  closed: 'ai.workspace.tool.appInspect.terminalStatus.closed',
  error: 'ai.workspace.tool.appInspect.terminalStatus.error',
};

const APP_INSPECT_PORT_FORWARD_KIND_KEYS: Readonly<Record<string, LocaleKey>> = {
  local: 'ai.workspace.tool.appInspect.portForwardKind.local',
  remote: 'ai.workspace.tool.appInspect.portForwardKind.remote',
  dynamic: 'ai.workspace.tool.appInspect.portForwardKind.dynamic',
};

const APP_INSPECT_PORT_FORWARD_STATUS_KEYS: Readonly<Record<string, LocaleKey>> = {
  active: 'ai.workspace.tool.appInspect.portForwardStatus.active',
  running: 'ai.workspace.tool.appInspect.portForwardStatus.running',
  starting: 'ai.workspace.tool.appInspect.portForwardStatus.starting',
  stopping: 'ai.workspace.tool.appInspect.portForwardStatus.stopping',
  stopped: 'ai.workspace.tool.appInspect.portForwardStatus.stopped',
  idle: 'ai.workspace.tool.appInspect.portForwardStatus.idle',
  failed: 'ai.workspace.tool.appInspect.portForwardStatus.failed',
  error: 'ai.workspace.tool.appInspect.portForwardStatus.error',
};

const APP_INSPECT_SESSION_STATUS_KEYS: Readonly<Record<string, LocaleKey>> = {
  idle: 'ai.workspace.appAction.sessionStatus.idle',
  running: 'ai.workspace.appAction.sessionStatus.running',
  waiting: 'ai.workspace.appAction.sessionStatus.waiting',
  waitingapproval: 'ai.workspace.appAction.sessionStatus.waiting',
  waitingquestion: 'ai.workspace.appAction.sessionStatus.waiting',
  completed: 'ai.workspace.appAction.sessionStatus.completed',
  failed: 'ai.workspace.appAction.sessionStatus.failed',
  cancelled: 'ai.workspace.appAction.sessionStatus.cancelled',
};

function isAppInspectResource(value: string | null): value is AppInspectResource {
  return value === 'profiles'
    || value === 'terminals'
    || value === 'portForwards'
    || value === 'sessions'
    || value === 'aiProviders';
}

function extractAppInspectPayload(node: ToolNode): AppInspectPayload | null {
  if (node.state !== 'succeeded') return null;
  if (node.name !== 'app_inspect' && node.nativeName !== 'app_inspect') return null;
  const output = asRecord(node.output);
  const input = asRecord(node.input);
  const rawResource = firstString(output, ['resource']) ?? firstString(input, ['resource']);
  if (!rawResource || !Array.isArray(output?.items)) return null;
  const items = output.items
    .map((item) => asRecord(item))
    .filter((item): item is UnknownRecord => item !== null);
  return {
    resource: rawResource,
    items,
    total: firstNumber(output, ['total']),
  };
}

function formatEndpoint(host: string | null, port: number | null, username: string | null): string | null {
  if (!host) return null;
  const hostPort = port !== null && port > 0 ? `${host}:${port}` : host;
  return username ? `${username}@${hostPort}` : hostPort;
}

interface AppInspectReadableRow {
  readonly primary: string;
  readonly secondary: string | null;
  readonly badge: string | null;
  readonly details: readonly string[];
}

function formatAppInspectItem(
  resource: AppInspectPayload['resource'],
  item: UnknownRecord,
  t: ReturnType<typeof useI18n>['t'],
): AppInspectReadableRow {
  const unnamed = t('ai.workspace.tool.appInspect.unnamedItem');
  const lookupLabel = (
    raw: string | null,
    map: Readonly<Record<string, LocaleKey>>,
  ): string | null => {
    if (!raw) return null;
    const key = map[raw.trim().toLowerCase().replace(/[\s-]/gu, '_')];
    if (key) return t(key);
    const compactKey = map[raw.trim().toLowerCase().replace(/[\s_-]/gu, '')];
    return compactKey ? t(compactKey) : null;
  };

  if (resource === 'profiles') {
    const name = firstString(item, ['name']);
    const host = firstString(item, ['host']);
    const port = firstNumber(item, ['port']);
    const username = firstString(item, ['username']);
    const primary = name ?? host ?? unnamed;
    const endpoint = formatEndpoint(host, port, username);
    const group = firstString(item, ['group']);
    const details: string[] = [];
    const authLabel = lookupLabel(firstString(item, ['authMethod']), APP_INSPECT_AUTH_LABEL_KEYS);
    if (authLabel) details.push(authLabel);
    if (item.hasJumpHost === true) details.push(t('ai.workspace.tool.appInspect.jumpHost'));
    const forwardCount = firstNumber(item, ['portForwardCount']);
    if (forwardCount !== null && forwardCount > 0) {
      details.push(t('ai.workspace.tool.appInspect.portForwardCount', { count: forwardCount }));
    }
    return {
      primary,
      secondary: endpoint && endpoint !== primary ? endpoint : null,
      badge: group,
      details,
    };
  }

  if (resource === 'terminals') {
    const title = firstString(item, ['title']);
    const host = firstString(item, ['host']);
    const port = firstNumber(item, ['port']);
    const username = firstString(item, ['username']);
    const primary = title ?? host ?? unnamed;
    const endpoint = formatEndpoint(host, port, username);
    const kindLabel = lookupLabel(firstString(item, ['kind']), APP_INSPECT_TERMINAL_KIND_KEYS);
    const statusLabel = lookupLabel(firstString(item, ['status']), APP_INSPECT_TERMINAL_STATUS_KEYS);
    const details = statusLabel ? [statusLabel] : [];
    return {
      primary,
      secondary: endpoint && endpoint !== primary ? endpoint : null,
      badge: kindLabel,
      details,
    };
  }

  if (resource === 'portForwards') {
    const primary = firstString(item, ['name']) ?? unnamed;
    const kindLabel = lookupLabel(firstString(item, ['kind']), APP_INSPECT_PORT_FORWARD_KIND_KEYS);
    const statusLabel = lookupLabel(firstString(item, ['status']), APP_INSPECT_PORT_FORWARD_STATUS_KEYS);
    const details = statusLabel ? [statusLabel] : [];
    return {
      primary,
      secondary: null,
      badge: kindLabel,
      details,
    };
  }

  if (resource === 'aiProviders') {
    const primary = firstString(item, ['displayName', 'presetId']) ?? unnamed;
    const defaultModel = firstString(item, ['defaultModel']);
    const baseUrl = firstString(item, ['baseUrl']);
    const secondaryCandidate = defaultModel ?? baseUrl;
    const badge = item.isDefaultRoute === true ? t('ai.workspace.tool.appInspect.aiProvider.default') : null;
    const details: string[] = [];
    const modelCount = Array.isArray(item.models)
      ? item.models.filter((entry) => typeof entry === 'string' && entry.trim().length > 0).length
      : 0;
    if (modelCount > 0) {
      details.push(modelCount === 1
        ? t('ai.workspace.tool.appInspect.aiProvider.modelCountSingle')
        : t('ai.workspace.tool.appInspect.aiProvider.modelCount', { count: modelCount }));
    }
    if (typeof item.hasApiKey === 'boolean') {
      details.push(t(item.hasApiKey
        ? 'ai.workspace.tool.appInspect.aiProvider.configured'
        : 'ai.workspace.tool.appInspect.aiProvider.unconfigured'));
    }
    return {
      primary,
      secondary: secondaryCandidate && secondaryCandidate !== primary ? secondaryCandidate : null,
      badge,
      details,
    };
  }

  if (resource === 'sessions') {
    const primary = firstString(item, ['title']) ?? unnamed;
    const targetLabel = firstString(item, ['targetLabel']);
    const statusLabel = lookupLabel(firstString(item, ['status']), APP_INSPECT_SESSION_STATUS_KEYS);
    const details: string[] = [];
    if (statusLabel) details.push(statusLabel);
    if (item.archived === true) details.push(t('ai.workspace.tool.appInspect.archived'));
    return {
      primary,
      secondary: targetLabel && targetLabel !== primary ? targetLabel : null,
      badge: null,
      details,
    };
  }

  const primary = firstString(item, ['displayName', 'name', 'title', 'label', 'host']) ?? unnamed;
  const secondaryCandidate = firstString(item, ['summary', 'description', 'targetLabel', 'baseUrl', 'path', 'host']);
  const status = firstString(item, ['status', 'state']);
  return {
    primary,
    secondary: secondaryCandidate && secondaryCandidate !== primary ? secondaryCandidate : null,
    badge: null,
    details: status ? [status] : [],
  };
}

function AppInspectSurface({
  payload,
  scrollable,
  headerAction,
}: {
  readonly payload: AppInspectPayload;
  readonly scrollable: boolean;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const rows = useMemo(
    () => payload.items.map((item) => formatAppInspectItem(payload.resource, item, t)),
    [payload.items, payload.resource, t],
  );
  const partialCount = payload.total !== null && payload.total > payload.items.length
    ? t('ai.workspace.tool.appInspect.showingPartial', { shown: payload.items.length, total: payload.total })
    : null;
  const separator = t('ai.workspace.turnProcess.separator');
  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="appInspect"
      data-app-inspect-resource={payload.resource}
    >
      {headerAction && (
        <ToolSurfaceHeader
          title={t(isAppInspectResource(payload.resource)
            ? APP_INSPECT_RESOURCE_LABEL_KEYS[payload.resource]
            : 'ai.workspace.tool.title.appInspect')}
        >
          {headerAction}
        </ToolSurfaceHeader>
      )}
      {rows.length === 0 ? (
        <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground" data-app-inspect-empty="">
          {t('ai.workspace.tool.appInspect.empty')}
        </div>
      ) : (
        <ToolScrollArea className="max-h-65 min-w-0 max-w-full" scrollable={scrollable}>
          <ul className="m-0 flex min-w-0 list-none flex-col divide-y divide-border/50 p-0 font-sans text-xs">
            {rows.map((row, index) => (
              <li
                key={index}
                className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3.5 py-1.5"
                data-app-inspect-item=""
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">{row.primary}</span>
                  {row.secondary && (
                    <span className="min-w-0 font-mono text-muted-foreground [overflow-wrap:anywhere]">{row.secondary}</span>
                  )}
                </div>
                {(row.badge || row.details.length > 0) && (
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-muted-foreground">
                    {row.badge && (
                      <Badge variant="outline" size="sm" className="font-normal text-muted-foreground">
                        {row.badge}
                      </Badge>
                    )}
                    {row.details.length > 0 && (
                      <span className="whitespace-nowrap">{row.details.join(separator)}</span>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </ToolScrollArea>
      )}
      {partialCount && (
        <div
          className="border-t border-border/50 px-3.5 py-1.5 font-sans text-xs text-muted-foreground"
          data-app-inspect-partial=""
        >
          {partialCount}
        </div>
      )}
    </div>
  );
}

const FLEET_TOOL_TITLE_KEYS: Readonly<Record<string, LocaleKey>> = {
  fleet_plan: 'ai.workspace.tool.title.fleetPlan',
  fleet_start: 'ai.workspace.tool.title.fleetStart',
  fleet_pause: 'ai.workspace.tool.title.fleetPause',
  fleet_resume: 'ai.workspace.tool.title.fleetResume',
  fleet_abort: 'ai.workspace.tool.title.fleetAbort',
  fleet_reconcile: 'ai.workspace.tool.title.fleetReconcile',
};

interface TransferFilePayload {
  readonly direction: 'upload' | 'download' | null;
  readonly sourcePath: string | null;
  readonly destinationPath: string | null;
  readonly bytesTransferred: number | null;
  readonly verified: boolean;
}

function extractTransferFilePayload(node: ToolNode): TransferFilePayload | null {
  if (node.name !== 'transfer_file' && node.nativeName !== 'transfer_file') return null;
  const input = asRecord(node.input);
  const output = asRecord(node.output);
  const rawDirection = (firstString(output, ['direction']) ?? firstString(input, ['direction']))?.toLowerCase();
  const direction = rawDirection === 'upload' || rawDirection === 'download' ? rawDirection : null;
  const rawSourcePath = firstString(output, ['sourcePath']) ?? firstString(input, ['sourcePath']);
  const rawDestinationPath = firstString(output, ['destinationPath']) ?? firstString(input, ['destinationPath']);
  const sourcePath = rawSourcePath ? stripWindowsVerbatimPath(rawSourcePath) : null;
  const destinationPath = rawDestinationPath ? stripWindowsVerbatimPath(rawDestinationPath) : null;
  const bytesTransferred = firstNumber(output, ['bytesTransferred']);
  const verified = output?.verified === true;
  if (!direction && !sourcePath && !destinationPath) return null;
  return { direction, sourcePath, destinationPath, bytesTransferred, verified };
}

function localizedTransferSummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  const payload = extractTransferFilePayload(node);
  if (!payload) return null;
  const directionLabel = payload.direction
    ? t(payload.direction === 'upload' ? 'ai.workspace.tool.transfer.upload' : 'ai.workspace.tool.transfer.download')
    : null;
  const targetPath = payload.destinationPath ?? payload.sourcePath;
  if (directionLabel && targetPath) {
    return `${directionLabel}${t('ai.workspace.turnProcess.separator')}${targetPath}`;
  }
  return targetPath ?? directionLabel;
}

function TransferSurface({
  payload,
  headerAction,
}: {
  readonly payload: TransferFilePayload;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const directionLabel = payload.direction
    ? t(payload.direction === 'upload' ? 'ai.workspace.tool.transfer.upload' : 'ai.workspace.tool.transfer.download')
    : null;
  const separator = t('ai.workspace.turnProcess.separator');
  const metaParts: string[] = [];
  if (payload.bytesTransferred !== null) metaParts.push(formatByteSize(payload.bytesTransferred));
  if (payload.verified) metaParts.push(t('ai.workspace.tool.transfer.verified'));
  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="transfer"
    >
      {headerAction && (
        <ToolSurfaceHeader title={t('ai.workspace.tool.title.transferFile')}>
          {headerAction}
        </ToolSurfaceHeader>
      )}
      <div className="flex min-w-0 flex-col gap-1.5 px-3.5 py-2.5 font-sans text-xs">
        {(directionLabel || metaParts.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
            {directionLabel && (
              <Badge variant="outline" size="sm" className="font-normal text-muted-foreground">
                {directionLabel}
              </Badge>
            )}
            {metaParts.length > 0 && <span>{metaParts.join(separator)}</span>}
          </div>
        )}
        {payload.sourcePath && (
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="shrink-0 text-muted-foreground">{t('ai.workspace.tool.transfer.source')}</span>
            <span className="min-w-0 font-mono text-foreground [overflow-wrap:anywhere]">{payload.sourcePath}</span>
          </div>
        )}
        {payload.destinationPath && (
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="shrink-0 text-muted-foreground">{t('ai.workspace.tool.transfer.destination')}</span>
            <span className="min-w-0 font-mono text-foreground [overflow-wrap:anywhere]">{payload.destinationPath}</span>
          </div>
        )}
      </div>
    </div>
  );
}

interface ProposeSkillPayload {
  readonly status: 'saved' | 'revision_requested' | 'cancelled' | null;
  readonly name: string | null;
  readonly scope: 'user' | 'workspace' | null;
  readonly path: string | null;
  readonly note: string | null;
  readonly summary: string | null;
}

function extractProposeSkillPayload(node: ToolNode): ProposeSkillPayload | null {
  if (node.name !== 'propose_skill' && node.nativeName !== 'propose_skill') return null;
  const output = asRecord(node.output);
  const input = asRecord(node.input);
  const rawStatus = firstString(output, ['status']);
  const status: ProposeSkillPayload['status'] = rawStatus === 'saved'
    || rawStatus === 'revision_requested'
    || rawStatus === 'cancelled'
    ? rawStatus
    : null;
  const rawScope = firstString(output, ['scope']) ?? firstString(input, ['scope']);
  const scope: ProposeSkillPayload['scope'] = rawScope === 'user' || rawScope === 'workspace' ? rawScope : null;
  const name = firstString(output, ['name']) ?? firstString(input, ['name']);
  const path = firstString(output, ['savedPath', 'relativePath']);
  const note = firstString(output, ['note']);
  const summary = node.summary?.trim() || null;
  if (!status && !name && !path && !note && !summary) return null;
  return { status, name, scope, path, note, summary };
}

function localizedProposeSkillSummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  const payload = extractProposeSkillPayload(node);
  if (!payload) return null;
  const statusLabel = payload.status === 'saved'
    ? t('ai.workspace.tool.proposeSkill.saved')
    : payload.status === 'revision_requested'
      ? t('ai.workspace.tool.proposeSkill.revisionRequested')
      : payload.status === 'cancelled'
        ? t('ai.workspace.tool.proposeSkill.cancelled')
        : null;
  const nameLabel = payload.name ? `/${payload.name}` : null;
  if (statusLabel && nameLabel) {
    return `${statusLabel}${t('ai.workspace.turnProcess.separator')}${nameLabel}`;
  }
  return nameLabel ?? statusLabel;
}

function ProposeSkillSurface({
  payload,
  headerAction,
}: {
  readonly payload: ProposeSkillPayload;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const statusLabel = payload.status === 'saved'
    ? t('ai.workspace.tool.proposeSkill.saved')
    : payload.status === 'revision_requested'
      ? t('ai.workspace.tool.proposeSkill.revisionRequested')
      : payload.status === 'cancelled'
        ? t('ai.workspace.tool.proposeSkill.cancelled')
        : null;
  const scopeLabel = payload.scope === 'user'
    ? t('ai.workspace.tool.proposeSkill.scope.user')
    : payload.scope === 'workspace'
      ? t('ai.workspace.tool.proposeSkill.scope.workspace')
      : null;
  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="propose-skill"
    >
      {headerAction && (
        <ToolSurfaceHeader title={t('ai.workspace.tool.title.proposeSkill')}>
          {headerAction}
        </ToolSurfaceHeader>
      )}
      <div className="flex min-w-0 flex-col gap-1.5 px-3.5 py-2.5 font-sans text-xs">
        {(statusLabel || payload.name || scopeLabel) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {statusLabel && (
              <Badge variant="outline" size="sm" className="font-normal text-muted-foreground">
                {statusLabel}
              </Badge>
            )}
            {payload.name && <span className="font-mono font-medium text-foreground">/{payload.name}</span>}
            {scopeLabel && <span className="text-muted-foreground">{scopeLabel}</span>}
          </div>
        )}
        {payload.path && (
          <div className="min-w-0 font-mono text-muted-foreground [overflow-wrap:anywhere]">{payload.path}</div>
        )}
        {payload.note && (
          <div className="min-w-0 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">{payload.note}</div>
        )}
        {!statusLabel && !payload.path && !payload.note && payload.summary && (
          <div className="min-w-0 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{payload.summary}</div>
        )}
      </div>
    </div>
  );
}

interface LoadedSkillToolPayload {
  readonly name: string | null;
  readonly instructions: string;
  readonly relativePath: string | null;
}

function extractLoadedSkillToolPayload(node: ToolNode): LoadedSkillToolPayload | null {
  if (node.name !== 'skill' && node.nativeName !== 'skill') return null;
  const output = asRecord(node.output);
  if (typeof output?.instructions !== 'string') return null;
  const input = asRecord(node.input);
  const provenance = asRecord(output.provenance);
  return {
    name: firstString(output, ['name']) ?? firstString(input, ['name']),
    instructions: output.instructions.trim(),
    relativePath: firstString(provenance, ['relativePath']),
  };
}

function localizedSkillToolSummary(node: ToolNode): string | null {
  if (node.name !== 'skill' && node.nativeName !== 'skill') return null;
  const input = asRecord(node.input);
  const output = asRecord(node.output);
  const name = firstString(output, ['name']) ?? firstString(input, ['name']);
  return name ? `/${name}` : null;
}

function SkillToolSurface({
  payload,
  showCopyActions,
  scrollable,
}: {
  readonly payload: LoadedSkillToolPayload;
  readonly showCopyActions: boolean;
  readonly scrollable: boolean;
}) {
  const { t } = useI18n();
  const body = payload.relativePath
    ? `${payload.instructions}\n\n${t('ai.workspace.skills.source')}: ${payload.relativePath}`
    : payload.instructions;
  return (
    <div className="ai-io-card my-1 ml-1 flex min-w-0 max-w-[calc(100%-4px)] flex-col gap-2" data-ai-tool-view="skill">
      <AiToolTextSection
        title={t('ai.workspace.skills.instructions')}
        text={body}
        copyText={showCopyActions ? `${t('ai.workspace.skills.instructions')}\n${body}` : undefined}
        copyLabel={t('ai.workspace.tool.copyOutput')}
        scrollable={scrollable}
      />
    </div>
  );
}

interface McpToolPayload {
  readonly serverId: string | null;
  readonly toolName: string | null;
  readonly args: ReadonlyArray<readonly [string, string]>;
  readonly outputText: string | null;
  readonly isError: boolean;
}

function formatMcpArgValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return formatToolValue(value);
}

function isOffloadedToolResultRecord(record: UnknownRecord | null): boolean {
  return Boolean(
    record
    && record.readWith === 'read_tool_result'
    && typeof record.artifactRef === 'string'
    && record.artifactRef.trim().length > 0,
  );
}

function StoredOutputSurface({
  node,
  showCopyActions,
  scrollable,
  headerAction,
}: {
  readonly node: ToolNode;
  readonly showCopyActions: boolean;
  readonly scrollable: boolean;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const output = asRecord(node.output);
  const sizeBytes = firstNumber(output, ['sizeBytes']);
  const preview = firstString(output, ['detail', 'body', 'content', 'combinedOutput', 'stdout', 'stderr'])?.trim() || null;
  const notice = sizeBytes !== null && sizeBytes > 0
    ? t('ai.workspace.tool.storedOutputNotice', { size: formatByteSize(sizeBytes) })
    : t('ai.workspace.tool.storedOutputNoticeNoSize');
  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="stored-output"
    >
      {headerAction && (
        <ToolSurfaceHeader title={toolTitle(node, classifyAiTool(node.name, node.nativeName), t)}>
          {headerAction}
        </ToolSurfaceHeader>
      )}
      {preview && (
        <AiToolContentRegion text={showCopyActions ? preview : undefined} label={t('ai.workspace.tool.copyOutput')}>
          <ToolScrollArea className="max-h-65 min-w-0 max-w-full" scrollable={scrollable}>
            <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-detail-code ai-tool-text whitespace-pre-wrap [overflow-wrap:anywhere]')}>
              {bounded(preview)}
            </pre>
          </ToolScrollArea>
        </AiToolContentRegion>
      )}
      <div className={cn('px-3.5 py-2 font-sans text-xs text-muted-foreground', preview && 'border-t border-border/50')}>
        {notice}
      </div>
    </div>
  );
}

function extractMcpOutputText(
  output: unknown,
  t: ReturnType<typeof useI18n>['t'],
): { text: string | null; isError: boolean } {
  if (output === null || output === undefined) return { text: null, isError: false };
  if (typeof output === 'string') return { text: output, isError: false };
  const record = asRecord(output);
  if (!record) return { text: formatToolValue(output), isError: false };
  const isError = record.isError === true;
  if (isOffloadedToolResultRecord(record)) {
    const preview = firstString(record, ['detail', 'body', 'content'])?.trim() || null;
    const sizeBytes = firstNumber(record, ['sizeBytes']);
    const notice = sizeBytes !== null && sizeBytes > 0
      ? t('ai.workspace.tool.storedOutputNotice', { size: formatByteSize(sizeBytes) })
      : t('ai.workspace.tool.storedOutputNoticeNoSize');
    return { text: preview ? `${preview}\n\n${notice}` : notice, isError };
  }
  if (Array.isArray(record.content)) {
    const textParts = record.content
      .map((part) => {
        const entry = asRecord(part);
        return entry?.type === 'text' && typeof entry.text === 'string' ? entry.text : null;
      })
      .filter((part): part is string => part !== null);
    if (textParts.length > 0) return { text: textParts.join('\n'), isError };
  }
  if (record.structuredContent !== undefined) {
    return { text: formatToolValue(record.structuredContent), isError };
  }
  return { text: formatToolValue(output), isError };
}

function extractMcpToolPayload(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): McpToolPayload | null {
  if (node.name !== 'call_mcp_tool' && node.nativeName !== 'call_mcp_tool') return null;
  const input = asRecord(node.input);
  const serverId = firstString(input, ['serverId', 'server']);
  const toolName = firstString(input, ['toolName', 'tool']);
  const rawArgs = asRecord(input?.arguments) ?? (input
    ? Object.fromEntries(Object.entries(input).filter(([key]) => !['serverId', 'server', 'toolName', 'tool'].includes(key)))
    : null);
  const args = rawArgs
    ? Object.entries(rawArgs)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, formatMcpArgValue(value)] as const)
    : [];
  const extracted = extractMcpOutputText(node.output, t);
  return {
    serverId,
    toolName,
    args,
    outputText: extracted.text,
    isError: extracted.isError || node.state === 'failed' || node.state === 'rejected',
  };
}

function localizedMcpToolSummary(node: ToolNode): string | null {
  if (node.name !== 'call_mcp_tool' && node.nativeName !== 'call_mcp_tool') return null;
  const input = asRecord(node.input);
  const serverId = firstString(input, ['serverId', 'server']);
  const toolName = firstString(input, ['toolName', 'tool']);
  if (serverId && toolName) return `${serverId} / ${toolName}`;
  return toolName ?? serverId;
}

function McpSurface({
  payload,
  showCopyActions,
  showInput,
  scrollable,
  headerAction,
}: {
  readonly payload: McpToolPayload;
  readonly showCopyActions: boolean;
  readonly showInput: boolean;
  readonly scrollable: boolean;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const output = payload.outputText ? bounded(payload.outputText) : null;
  const hasArgs = showInput && payload.args.length > 0;
  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="mcp"
    >
      {headerAction && (
        <ToolSurfaceHeader title={payload.serverId && payload.toolName ? `${payload.serverId} / ${payload.toolName}` : t('ai.workspace.tool.title.mcp')}>
          {headerAction}
        </ToolSurfaceHeader>
      )}
      {hasArgs && (
        <div className="flex min-w-0 flex-col gap-1 px-3.5 py-2 font-sans text-xs" data-mcp-arguments="">
          {payload.args.map(([key, value]) => (
            <div key={key} className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="shrink-0 text-muted-foreground">{key}</span>
              <span className="min-w-0 font-mono text-foreground [overflow-wrap:anywhere]">{value}</span>
            </div>
          ))}
        </div>
      )}
      {output ? (
        <div className={cn('min-w-0', hasArgs && 'border-t border-border/50')}>
          <AiToolContentRegion text={showCopyActions ? payload.outputText ?? undefined : undefined} label={t('ai.workspace.tool.copyOutput')}>
            <ToolScrollArea className="max-h-65 min-w-0 max-w-full" scrollable={scrollable}>
              <pre
                className={cn(AI_CONTENT_CODE_CLASS, 'ai-io-text whitespace-pre-wrap [overflow-wrap:anywhere]')}
                data-error={payload.isError || undefined}
              >
                {output}
              </pre>
            </ToolScrollArea>
          </AiToolContentRegion>
        </div>
      ) : !hasArgs ? (
        <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground">
          {t('ai.workspace.tool.noOutput')}
        </div>
      ) : null}
    </div>
  );
}

const DIAGNOSTIC_TOOL_NAMES = new Set([
  'inspect_host',
  'inspect_service',
  'query_logs',
  'diagnose_endpoint',
]);

function isDiagnosticTool(node: ToolNode): boolean {
  return DIAGNOSTIC_TOOL_NAMES.has(node.name) || (node.nativeName ? DIAGNOSTIC_TOOL_NAMES.has(node.nativeName) : false);
}

function unwrapDiagnosticEnvelope(output: unknown): {
  readonly data: UnknownRecord | null;
  readonly errorDetail: string | null;
} {
  const record = asRecord(output);
  if (!record) return { data: null, errorDetail: null };
  const envelopeStatus = firstString(record, ['status']);
  if (envelopeStatus && envelopeStatus !== 'ok') {
    const detail = firstString(record, ['detail']) ?? firstString(record, ['code']);
    return { data: null, errorDetail: detail ?? envelopeStatus };
  }
  return { data: asRecord(record.data) ?? record, errorDetail: null };
}

interface DiagnosticObservation {
  readonly status: 'ok' | 'unavailable';
  readonly data: UnknownRecord | null;
  readonly detail: string | null;
}

function unwrapObservation(value: unknown): DiagnosticObservation | null {
  const record = asRecord(value);
  if (!record) return null;
  const status = firstString(record, ['status']);
  if (status === 'unavailable') {
    return { status: 'unavailable', data: null, detail: firstString(record, ['detail', 'code']) };
  }
  const inner = asRecord(record.data);
  if (inner) return { status: 'ok', data: inner, detail: null };
  return { status: 'ok', data: record, detail: null };
}

interface DiagnosticHostPayload {
  readonly system: DiagnosticObservation | null;
  readonly cpu: DiagnosticObservation | null;
  readonly memory: DiagnosticObservation | null;
  readonly disk: DiagnosticObservation | null;
  readonly capabilities: DiagnosticObservation | null;
}

function extractDiagnosticHostPayload(node: ToolNode): DiagnosticHostPayload | null {
  if (node.name !== 'inspect_host' && node.nativeName !== 'inspect_host') return null;
  const { data } = unwrapDiagnosticEnvelope(node.output);
  const observations = asRecord(data?.observations);
  if (!observations) return null;
  const system = unwrapObservation(observations.system);
  const cpu = unwrapObservation(observations.cpu);
  const memory = unwrapObservation(observations.memory);
  const disk = unwrapObservation(observations.disk);
  const capabilities = unwrapObservation(observations.capabilities);
  if (!system && !cpu && !memory && !disk && !capabilities) return null;
  return { system, cpu, memory, disk, capabilities };
}

interface DiagnosticServicePayload {
  readonly manager: string | null;
  readonly service: string;
  readonly activeState: string | null;
  readonly subState: string | null;
  readonly loadState: string | null;
  readonly result: string | null;
  readonly mainPid: number | null;
  readonly restarts: number | null;
  readonly serviceType: string | null;
}

function extractDiagnosticServicePayload(node: ToolNode): DiagnosticServicePayload | null {
  if (node.name !== 'inspect_service' && node.nativeName !== 'inspect_service') return null;
  const { data } = unwrapDiagnosticEnvelope(node.output);
  const properties = asRecord(data?.properties);
  const service = firstString(data, ['service']) ?? firstString(asRecord(node.input), ['service']);
  if (!service || !properties) return null;
  return {
    manager: firstString(data, ['manager']),
    service,
    activeState: firstString(properties, ['ActiveState']),
    subState: firstString(properties, ['SubState']),
    loadState: firstString(properties, ['LoadState']),
    result: firstString(properties, ['Result']),
    mainPid: firstNumber(properties, ['MainPID']),
    restarts: firstNumber(properties, ['NRestarts']),
    serviceType: firstString(properties, ['Type']),
  };
}

interface DiagnosticLogEntry {
  readonly timestamp: string | null;
  readonly level: 'err' | 'warn' | 'info' | 'debug' | null;
  readonly message: string;
}

interface DiagnosticLogsPayload {
  readonly service: string | null;
  readonly keyword: string | null;
  readonly entries: readonly DiagnosticLogEntry[];
  readonly truncated: boolean;
}

function formatJournalTimestamp(timestampUnixUs: number): string | null {
  if (!Number.isFinite(timestampUnixUs) || timestampUnixUs <= 0) return null;
  const date = new Date(Math.floor(timestampUnixUs / 1000));
  if (Number.isNaN(date.getTime())) return null;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function journalPriorityLevel(priority: unknown): DiagnosticLogEntry['level'] {
  const num = typeof priority === 'number'
    ? priority
    : typeof priority === 'string' && /^\d+$/u.test(priority.trim())
      ? Number(priority.trim())
      : null;
  if (num === null) return null;
  if (num <= 3) return 'err';
  if (num === 4) return 'warn';
  if (num <= 6) return 'info';
  return 'debug';
}

function extractDiagnosticLogsPayload(node: ToolNode): DiagnosticLogsPayload | null {
  if (node.name !== 'query_logs' && node.nativeName !== 'query_logs') return null;
  const { data } = unwrapDiagnosticEnvelope(node.output);
  if (!data || !Array.isArray(data.entries)) return null;
  const input = asRecord(node.input);
  const entries: DiagnosticLogEntry[] = [];
  for (const item of data.entries) {
    const entry = asRecord(item);
    if (!entry || typeof entry.message !== 'string') continue;
    const ts = firstNumber(entry, ['timestampUnixUs']);
    entries.push({
      timestamp: ts !== null ? formatJournalTimestamp(ts) : null,
      level: journalPriorityLevel(entry.priority),
      message: entry.message,
    });
  }
  return {
    service: firstString(data, ['service']) ?? firstString(input, ['service']),
    keyword: firstString(input, ['keyword']),
    entries,
    truncated: data.hasMore === true || data.truncated === true,
  };
}

function formatDiagnosticLogsText(payload: DiagnosticLogsPayload): string {
  return payload.entries
    .map((entry) => {
      const prefix = [entry.timestamp, entry.level ? entry.level.toUpperCase() : null].filter(Boolean).join(' ');
      return prefix ? `${prefix} ${entry.message}` : entry.message;
    })
    .join('\n');
}

interface DiagnosticEndpointStage {
  readonly key: 'dns' | 'tcp' | 'tls' | 'http';
  readonly status: 'ok' | 'failed' | 'denied';
  readonly detail: string | null;
  readonly durationMs: number | null;
}

interface DiagnosticEndpointPayload {
  readonly target: string;
  readonly stages: readonly DiagnosticEndpointStage[];
  readonly headline: string | null;
}

function formatEndpointTarget(host: string, port: number | null, protocol: string | null, path: string | null): string {
  const scheme = protocol?.toLowerCase() ?? null;
  const omitPort = (scheme === 'http' && port === 80) || (scheme === 'https' && port === 443);
  const authority = port !== null && !omitPort ? `${host}:${port}` : host;
  const suffix = (scheme === 'http' || scheme === 'https') && path ? (path.startsWith('/') ? path : `/${path}`) : '';
  return scheme ? `${scheme}://${authority}${suffix}` : `${authority}${suffix}`;
}

function extractDiagnosticEndpointPayload(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): DiagnosticEndpointPayload | null {
  if (node.name !== 'diagnose_endpoint' && node.nativeName !== 'diagnose_endpoint') return null;
  const { data } = unwrapDiagnosticEnvelope(node.output);
  const stagesRecord = asRecord(data?.stages);
  const input = asRecord(node.input);
  const host = firstString(data, ['host']) ?? firstString(input, ['host']);
  if (!host || !stagesRecord) return null;
  const port = firstNumber(data, ['port']) ?? firstNumber(input, ['port']);
  const protocol = firstString(data, ['protocol']) ?? firstString(input, ['protocol']);
  const path = firstString(input, ['path']);
  const target = formatEndpointTarget(host, port, protocol, path);
  const separator = t('ai.workspace.turnProcess.separator');
  const stages: DiagnosticEndpointStage[] = [];
  let headline: string | null = null;
  for (const key of ['dns', 'tcp', 'tls', 'http'] as const) {
    const stage = asRecord(stagesRecord[key]);
    const rawStatus = firstString(stage, ['status']);
    if (!stage || !rawStatus || rawStatus === 'notRun') continue;
    const status: DiagnosticEndpointStage['status'] = rawStatus === 'ok'
      ? 'ok'
      : rawStatus === 'denied'
        ? 'denied'
        : 'failed';
    let durationMs = firstNumber(stage, ['durationMs']);
    const parts: string[] = [];
    if (key === 'dns') {
      const addresses = Array.isArray(stage.addresses)
        ? stage.addresses.filter((item): item is string => typeof item === 'string' && item.length > 0)
        : [];
      if (addresses.length > 0) {
        parts.push(addresses.length <= 3 ? addresses.join(', ') : `${addresses.slice(0, 3).join(', ')} +${addresses.length - 3}`);
      }
      const err = firstString(stage, ['detail', 'code']);
      if (status !== 'ok' && err) parts.push(err);
    } else if (key === 'tcp') {
      const attempts = Array.isArray(stage.attempts) ? stage.attempts : [];
      const okAttempt = attempts.map(asRecord).find((attempt) => attempt?.status === 'ok');
      if (okAttempt) {
        const address = firstString(okAttempt, ['address']);
        if (address) parts.push(address);
        if (durationMs === null) durationMs = firstNumber(okAttempt, ['durationMs']);
      } else {
        const firstAttempt = attempts.map(asRecord).find(Boolean) ?? null;
        const address = firstString(firstAttempt, ['address']) ?? firstString(stage, ['address']);
        const code = firstString(firstAttempt, ['code']) ?? firstString(stage, ['code']);
        if (address) parts.push(address);
        if (code) parts.push(code);
      }
    } else if (key === 'tls') {
      const version = firstString(stage, ['version']);
      const cipher = firstString(stage, ['cipher']);
      const daysRemaining = firstNumber(stage, ['daysRemaining']);
      if (version) parts.push(version);
      if (cipher) parts.push(cipher);
      if (daysRemaining !== null) {
        parts.push(t('ai.workspace.tool.diagnostic.tlsDaysRemaining', { days: Math.round(daysRemaining) }));
      }
      if (status !== 'ok') {
        const err = firstString(stage, ['detail', 'code']);
        if (err) parts.push(err);
      }
    } else if (key === 'http') {
      const method = firstString(stage, ['method']);
      const statusCode = firstNumber(stage, ['statusCode']);
      const rawContentType = firstString(stage, ['contentType']);
      const contentType = rawContentType ? rawContentType.split(';')[0]?.trim() || null : null;
      if (statusCode !== null) {
        parts.push(method ? `${method} ${statusCode}` : `HTTP ${statusCode}`);
        headline = `HTTP ${statusCode}`;
      }
      if (contentType) parts.push(contentType);
      if (status !== 'ok') {
        const err = firstString(stage, ['detail', 'code']);
        if (err) parts.push(err);
      }
    }
    if (status !== 'ok' && !headline) {
      headline = `${key.toUpperCase()} ${t(status === 'denied' ? 'ai.workspace.tool.diagnostic.stageDenied' : 'ai.workspace.tool.diagnostic.stageFailed')}`;
    }
    stages.push({
      key,
      status,
      detail: parts.length > 0 ? parts.join(separator) : null,
      durationMs,
    });
  }
  if (stages.length === 0) return null;
  return { target, stages, headline };
}

function localizedDiagnosticSummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  if (!isDiagnosticTool(node)) return null;
  const separator = t('ai.workspace.turnProcess.separator');
  const input = asRecord(node.input);
  if (node.name === 'inspect_host' || node.nativeName === 'inspect_host') {
    const payload = extractDiagnosticHostPayload(node);
    const sys = payload?.system?.status === 'ok' ? payload.system.data : null;
    const hostname = firstString(sys, ['hostname']);
    const os = firstString(sys, ['os']);
    const arch = firstString(sys, ['architecture']);
    const osArch = [os, arch].filter(Boolean).join(' ');
    if (hostname && osArch) return `${hostname}${separator}${osArch}`;
    if (hostname || osArch) return hostname ?? osArch;
    const fields = Array.isArray(input?.fields)
      ? input.fields.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
    return fields.length > 0 ? fields.join(', ') : null;
  }
  if (node.name === 'inspect_service' || node.nativeName === 'inspect_service') {
    const payload = extractDiagnosticServicePayload(node);
    if (payload) {
      const state = payload.activeState
        ? (payload.subState ? `${payload.activeState} (${payload.subState})` : payload.activeState)
        : null;
      return state ? `${payload.service}${separator}${state}` : payload.service;
    }
    return firstString(input, ['service']);
  }
  if (node.name === 'query_logs' || node.nativeName === 'query_logs') {
    const payload = extractDiagnosticLogsPayload(node);
    const service = payload?.service ?? firstString(input, ['service']);
    const keyword = payload?.keyword ?? firstString(input, ['keyword']);
    const parts: string[] = [];
    if (service) parts.push(service);
    if (keyword) parts.push(`"${keyword}"`);
    if (payload) parts.push(t('ai.workspace.tool.diagnostic.logCount', { count: payload.entries.length }));
    return parts.length > 0 ? parts.join(separator) : null;
  }
  if (node.name === 'diagnose_endpoint' || node.nativeName === 'diagnose_endpoint') {
    const payload = extractDiagnosticEndpointPayload(node, t);
    if (payload) {
      return payload.headline ? `${payload.target}${separator}${payload.headline}` : payload.target;
    }
    const host = firstString(input, ['host']);
    if (!host) return null;
    return formatEndpointTarget(
      host,
      firstNumber(input, ['port']),
      firstString(input, ['protocol']),
      firstString(input, ['path']),
    );
  }
  return null;
}

function DiagnosticHostSurface({
  payload,
  headerAction,
}: {
  readonly payload: DiagnosticHostPayload;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const separator = t('ai.workspace.turnProcess.separator');
  const rows: Array<{ readonly key: string; readonly label: string; readonly value: string; readonly muted?: boolean }> = [];

  if (payload.system) {
    if (payload.system.status === 'unavailable') {
      rows.push({ key: 'system', label: t('ai.workspace.tool.diagnostic.system'), value: payload.system.detail ?? t('ai.workspace.tool.diagnostic.unavailable'), muted: true });
    } else if (payload.system.data) {
      const hostname = firstString(payload.system.data, ['hostname']);
      const os = firstString(payload.system.data, ['os']);
      const release = firstString(payload.system.data, ['release']);
      const arch = firstString(payload.system.data, ['architecture']);
      const osLine = [[os, release].filter(Boolean).join(' '), arch ? `(${arch})` : null].filter(Boolean).join(' ');
      const value = [hostname, osLine].filter(Boolean).join(separator);
      if (value) rows.push({ key: 'system', label: t('ai.workspace.tool.diagnostic.system'), value });
    }
  }

  if (payload.cpu) {
    if (payload.cpu.status === 'unavailable') {
      rows.push({ key: 'cpu', label: t('ai.workspace.tool.diagnostic.cpu'), value: payload.cpu.detail ?? t('ai.workspace.tool.diagnostic.unavailable'), muted: true });
    } else if (payload.cpu.data) {
      const cores = firstNumber(payload.cpu.data, ['logicalCount']);
      const loads = Array.isArray(payload.cpu.data.loadAverage1m5m15m)
        ? payload.cpu.data.loadAverage1m5m15m.filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
        : [];
      const parts: string[] = [];
      if (cores !== null) parts.push(t('ai.workspace.tool.diagnostic.cpuCores', { count: cores }));
      if (loads.length > 0) parts.push(t('ai.workspace.tool.diagnostic.load', { load: loads.map((item) => item.toFixed(2)).join(' / ') }));
      if (parts.length > 0) rows.push({ key: 'cpu', label: t('ai.workspace.tool.diagnostic.cpu'), value: parts.join(separator) });
    }
  }

  if (payload.memory) {
    if (payload.memory.status === 'unavailable') {
      rows.push({ key: 'memory', label: t('ai.workspace.tool.diagnostic.memory'), value: payload.memory.detail ?? t('ai.workspace.tool.diagnostic.unavailable'), muted: true });
    } else if (payload.memory.data) {
      const total = firstNumber(payload.memory.data, ['totalBytes']);
      const available = firstNumber(payload.memory.data, ['availableBytes']);
      const parts: string[] = [];
      if (total !== null) parts.push(t('ai.workspace.tool.diagnostic.memoryTotal', { total: formatByteSize(total) }));
      if (available !== null) parts.push(t('ai.workspace.tool.diagnostic.memoryAvailable', { available: formatByteSize(available) }));
      if (parts.length > 0) rows.push({ key: 'memory', label: t('ai.workspace.tool.diagnostic.memory'), value: parts.join(separator) });
    }
  }

  if (payload.disk) {
    if (payload.disk.status === 'unavailable') {
      rows.push({ key: 'disk', label: t('ai.workspace.tool.diagnostic.disk', { path: '/' }), value: payload.disk.detail ?? t('ai.workspace.tool.diagnostic.unavailable'), muted: true });
    } else if (payload.disk.data) {
      const diskPath = firstString(payload.disk.data, ['path']) ?? '/';
      const total = firstNumber(payload.disk.data, ['totalBytes']);
      const used = firstNumber(payload.disk.data, ['usedBytes']);
      const available = firstNumber(payload.disk.data, ['availableBytes', 'freeBytes']);
      const parts: string[] = [];
      if (used !== null && total !== null) {
        parts.push(t('ai.workspace.tool.diagnostic.diskUsage', { used: formatByteSize(used), total: formatByteSize(total) }));
      }
      if (available !== null) {
        parts.push(t('ai.workspace.tool.diagnostic.memoryAvailable', { available: formatByteSize(available) }));
      }
      if (parts.length > 0) rows.push({ key: 'disk', label: t('ai.workspace.tool.diagnostic.disk', { path: diskPath }), value: parts.join(separator) });
    }
  }

  const availableCommands: string[] = [];
  if (payload.capabilities?.status === 'ok' && payload.capabilities.data) {
    const commands = asRecord(payload.capabilities.data.commands);
    if (commands) {
      for (const [name, present] of Object.entries(commands)) {
        if (present === true) availableCommands.push(name);
      }
    }
  }

  return (
    <div
      className="ai-read-block @container/diagnostic-host my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="diagnostic-host"
    >
      {headerAction && (
        <ToolSurfaceHeader title={t('ai.workspace.tool.title.inspectHost')} icon={ServerIcon}>
          {headerAction}
        </ToolSurfaceHeader>
      )}
      <div className="flex min-w-0 flex-col divide-y divide-border/50 px-3.5 py-1 font-sans text-xs">
        {rows.length === 0 && availableCommands.length === 0 ? (
          <div className="py-1.5 text-muted-foreground" data-diagnostic-host-empty="">
            {t('ai.workspace.tool.noOutput')}
          </div>
        ) : (
          <>
            {rows.map((row) => (
              <div
                key={row.key}
                className="flex min-w-0 flex-col gap-y-0.5 py-1.5 @min-[28rem]/diagnostic-host:flex-row @min-[28rem]/diagnostic-host:items-baseline @min-[28rem]/diagnostic-host:justify-between @min-[28rem]/diagnostic-host:gap-x-4"
                data-diagnostic-host-row={row.key}
              >
                <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere] @min-[28rem]/diagnostic-host:max-w-[40%] @min-[28rem]/diagnostic-host:shrink-0">
                  {row.label}
                </span>
                <span
                  className={cn(
                    'min-w-0 [overflow-wrap:anywhere] @min-[28rem]/diagnostic-host:flex-1 @min-[28rem]/diagnostic-host:text-right',
                    row.muted ? 'text-muted-foreground' : 'font-mono text-foreground',
                  )}
                >
                  {row.value}
                </span>
              </div>
            ))}
            {availableCommands.length > 0 && (
              <div
                className="flex min-w-0 flex-col gap-y-1.5 py-1.5 @min-[28rem]/diagnostic-host:flex-row @min-[28rem]/diagnostic-host:items-start @min-[28rem]/diagnostic-host:justify-between @min-[28rem]/diagnostic-host:gap-x-4"
                data-diagnostic-host-row="capabilities"
              >
                <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere] @min-[28rem]/diagnostic-host:max-w-[40%] @min-[28rem]/diagnostic-host:shrink-0">
                  {t('ai.workspace.tool.diagnostic.capabilities')}
                </span>
                <div
                  className="flex min-w-0 flex-wrap items-center justify-start gap-1 @min-[28rem]/diagnostic-host:flex-1 @min-[28rem]/diagnostic-host:justify-end"
                  data-diagnostic-host-capabilities=""
                >
                  {availableCommands.map((cmd) => (
                    <Badge key={cmd} variant="outline" size="sm" className="font-mono font-normal text-muted-foreground">
                      {cmd}
                    </Badge>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function serviceStateBadgeTone(activeState: string | null): string {
  if (activeState === 'active') return BADGE_TONES.emerald;
  if (activeState === 'failed') return BADGE_TONES.rose;
  if (activeState === 'activating' || activeState === 'reloading' || activeState === 'deactivating') return BADGE_TONES.amber;
  return BADGE_TONES.neutral;
}

function DiagnosticServiceSurface({
  payload,
  headerAction,
}: {
  readonly payload: DiagnosticServicePayload;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const stateLabel = payload.activeState
    ? (payload.subState ? `${payload.activeState} (${payload.subState})` : payload.activeState)
    : null;
  const metaRows: Array<{ readonly key: string; readonly label: string; readonly value: string }> = [];
  if (payload.mainPid !== null && payload.mainPid > 0) {
    metaRows.push({ key: 'pid', label: t('ai.workspace.tool.diagnostic.pid'), value: String(payload.mainPid) });
  }
  if (payload.restarts !== null) {
    metaRows.push({ key: 'restarts', label: t('ai.workspace.tool.diagnostic.restarts'), value: String(payload.restarts) });
  }
  if (payload.serviceType) {
    metaRows.push({ key: 'type', label: t('ai.workspace.tool.diagnostic.type'), value: payload.serviceType });
  }
  if (payload.loadState) {
    metaRows.push({ key: 'loadState', label: t('ai.workspace.tool.diagnostic.loadState'), value: payload.loadState });
  }
  if (payload.result) {
    metaRows.push({ key: 'result', label: t('ai.workspace.tool.diagnostic.result'), value: payload.result });
  }

  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="diagnostic-service"
    >
      <ToolSurfaceHeader title={payload.service} icon={ActivityIcon}>
        {stateLabel && (
          <Badge variant="secondary" size="sm" className={serviceStateBadgeTone(payload.activeState)}>
            {stateLabel}
          </Badge>
        )}
        {payload.manager && (
          <Badge variant="outline" size="sm" className="font-normal text-muted-foreground">
            {payload.manager}
          </Badge>
        )}
        {headerAction}
      </ToolSurfaceHeader>
      {metaRows.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 px-3.5 py-2 font-sans text-xs">
          {metaRows.map((row) => (
            <div key={row.key} className="inline-flex items-baseline gap-1.5">
              <span className="text-muted-foreground">{row.label}</span>
              <span className="font-mono text-foreground">{row.value}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function DiagnosticLogsSurface({
  payload,
  showCopyActions,
  scrollable,
  headerAction,
}: {
  readonly payload: DiagnosticLogsPayload;
  readonly showCopyActions: boolean;
  readonly scrollable: boolean;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const separator = t('ai.workspace.turnProcess.separator');
  const copyText = useMemo(() => formatDiagnosticLogsText(payload), [payload]);
  const titleParts: string[] = [];
  if (payload.service) titleParts.push(payload.service);
  if (payload.keyword) titleParts.push(`"${payload.keyword}"`);
  const headerTitle = titleParts.length > 0 ? titleParts.join(separator) : t('ai.workspace.tool.title.queryLogs');

  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="diagnostic-logs"
    >
      <ToolSurfaceHeader
        title={headerTitle}
        icon={FileTextIcon}
        copyText={showCopyActions && copyText ? copyText : undefined}
        copyLabel={t('ai.workspace.tool.copyOutput')}
      >
        <Badge variant="outline" size="sm" className="font-normal text-muted-foreground">
          {t('ai.workspace.tool.diagnostic.logCount', { count: payload.entries.length })}
        </Badge>
        {headerAction}
      </ToolSurfaceHeader>
      {payload.entries.length === 0 ? (
        <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground" data-diagnostic-logs-empty="">
          {t('ai.workspace.tool.diagnostic.logEmpty')}
        </div>
      ) : (
        <>
          <ToolScrollArea className="max-h-65 min-w-0 max-w-full" scrollable={scrollable}>
            <div className="flex min-w-0 flex-col divide-y divide-border/40 px-3.5 py-1.5 font-mono text-xs">
              {payload.entries.map((entry, index) => (
                <div key={index} className="flex min-w-0 items-baseline gap-2 py-1 leading-relaxed">
                  {entry.timestamp && (
                    <span className="shrink-0 tabular-nums text-muted-foreground">{entry.timestamp}</span>
                  )}
                  {entry.level && (entry.level === 'err' || entry.level === 'warn') && (
                    <Badge
                      variant="secondary"
                      size="sm"
                      className={cn('shrink-0 font-mono text-[10px]', entry.level === 'err' ? BADGE_TONES.rose : BADGE_TONES.amber)}
                    >
                      {entry.level.toUpperCase()}
                    </Badge>
                  )}
                  <span className="min-w-0 flex-1 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                    {entry.message}
                  </span>
                </div>
              ))}
            </div>
          </ToolScrollArea>
          {payload.truncated && (
            <div
              className="border-t border-border/50 px-3.5 py-1.5 font-sans text-xs text-muted-foreground"
              data-diagnostic-logs-truncated=""
            >
              {t('ai.workspace.tool.diagnostic.logTruncated', { count: payload.entries.length })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function DiagnosticEndpointSurface({
  payload,
  headerAction,
}: {
  readonly payload: DiagnosticEndpointPayload;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="diagnostic-endpoint"
    >
      <ToolSurfaceHeader title={payload.target} icon={GlobeIcon}>
        {headerAction}
      </ToolSurfaceHeader>
      <div className="flex min-w-0 flex-col divide-y divide-border/50 px-3.5 py-1 font-sans text-xs">
        {payload.stages.map((stage) => (
          <div key={stage.key} className="flex min-w-0 items-start justify-between gap-x-3 py-1.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <Badge variant="outline" size="sm" className="font-mono font-normal text-muted-foreground">
                {stage.key.toUpperCase()}
              </Badge>
              <Badge
                variant="secondary"
                size="sm"
                className={stage.status === 'ok' ? BADGE_TONES.emerald : stage.status === 'denied' ? BADGE_TONES.amber : BADGE_TONES.rose}
              >
                {t(
                  stage.status === 'ok'
                    ? 'ai.workspace.tool.diagnostic.stageOk'
                    : stage.status === 'denied'
                      ? 'ai.workspace.tool.diagnostic.stageDenied'
                      : 'ai.workspace.tool.diagnostic.stageFailed',
                )}
              </Badge>
              {stage.detail && (
                <span className="min-w-0 font-mono text-foreground [overflow-wrap:anywhere]">
                  {stage.detail}
                </span>
              )}
            </div>
            {stage.durationMs !== null && (
              <span className="shrink-0 pt-0.5 tabular-nums text-muted-foreground">
                {formatToolDuration(stage.durationMs, t)}
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

const TERMINAL_WAIT_REASON_KEYS: Readonly<Record<string, LocaleKey>> = {
  screenChanged: 'ai.workspace.tool.terminalInteractive.wait.screenChanged',
  outputObserved: 'ai.workspace.tool.terminalInteractive.wait.outputObserved',
  lifecycleObserved: 'ai.workspace.tool.terminalInteractive.wait.lifecycleObserved',
  textFound: 'ai.workspace.tool.terminalInteractive.wait.textFound',
  idle: 'ai.workspace.tool.terminalInteractive.wait.idle',
  closed: 'ai.workspace.tool.terminalInteractive.wait.closed',
  timedOut: 'ai.workspace.tool.terminalInteractive.wait.timedOut',
};

function extractTerminalScreenText(record: UnknownRecord): string | null {
  const snapshot = asRecord(record.snapshot);
  if (!snapshot || !Array.isArray(snapshot.content)) return null;
  const lines = snapshot.content.filter((line): line is string => typeof line === 'string');
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') {
    end -= 1;
  }
  return lines.slice(0, end).join('\n');
}

interface TerminalScreenPayload {
  readonly title: string | null;
  readonly dimensions: string | null;
  readonly waitReason: string | null;
  readonly redacted: boolean;
  readonly screenText: string;
}

function extractTerminalScreenPayload(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): TerminalScreenPayload | null {
  const isRead = node.name === 'read_terminal' || node.nativeName === 'read_terminal';
  const isWait = node.name === 'wait_terminal' || node.nativeName === 'wait_terminal';
  if (!isRead && !isWait) return null;
  const output = asRecord(node.output);
  if (!output) return null;
  const snapshot = asRecord(output.snapshot);
  const screenText = extractTerminalScreenText(output);
  const rawReason = firstString(output, ['reason']);
  const waitReason = rawReason && TERMINAL_WAIT_REASON_KEYS[rawReason]
    ? t(TERMINAL_WAIT_REASON_KEYS[rawReason])
    : null;
  if (screenText === null && !waitReason) return null;
  const cols = firstNumber(snapshot, ['columns']);
  const rows = firstNumber(snapshot, ['rows']);
  return {
    title: firstString(snapshot, ['title']),
    dimensions: cols !== null && rows !== null ? `${cols}×${rows}` : null,
    waitReason,
    redacted: output.credentialLikePrompt === true,
    screenText: screenText ?? '',
  };
}

function isActionOnlyTerminalControl(node: ToolNode): boolean {
  const name = node.nativeName ?? node.name;
  return (
    node.name === 'write_terminal_input' || name === 'write_terminal_input'
    || node.name === 'write_process_input' || name === 'write_process_input'
    || node.name === 'write_stdin' || name === 'write_stdin'
    || node.name === 'kill_process' || name === 'kill_process'
  );
}

function localizedTerminalInteractiveSummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  const separator = t('ai.workspace.turnProcess.separator');
  const input = asRecord(node.input);
  const output = asRecord(node.output);
  if (node.name === 'read_terminal' || node.nativeName === 'read_terminal') {
    const payload = extractTerminalScreenPayload(node, t);
    if (!payload) return null;
    const parts = [payload.title, payload.dimensions, payload.redacted ? t('ai.workspace.tool.terminalInteractive.redacted') : null]
      .filter((item): item is string => Boolean(item));
    return parts.length > 0 ? parts.join(separator) : null;
  }
  if (node.name === 'wait_terminal' || node.nativeName === 'wait_terminal') {
    const payload = extractTerminalScreenPayload(node, t);
    const matchText = firstString(input, ['text']);
    const parts = [payload?.waitReason, matchText ? `"${matchText.split('\n')[0]}"` : null]
      .filter((item): item is string => Boolean(item));
    return parts.length > 0 ? parts.join(separator) : null;
  }
  if (node.name === 'write_terminal_input' || node.nativeName === 'write_terminal_input') {
    if (input?.contentPersisted === false) {
      return t('ai.workspace.tool.terminalInteractive.privateInput');
    }
    const key = firstString(input, ['key']);
    if (key) return t('ai.workspace.tool.terminalInteractive.keyInput', { key });
    const text = firstString(input, ['text']);
    return text ? text.split('\n')[0] : null;
  }
  if (node.name === 'write_process_input' || node.nativeName === 'write_process_input'
    || node.name === 'write_stdin' || node.nativeName === 'write_stdin') {
    const acceptedBytes = firstNumber(output, ['acceptedBytes']);
    const closed = output?.closed === true || input?.close === true;
    const parts: string[] = [];
    if (acceptedBytes !== null) {
      parts.push(t('ai.workspace.tool.terminalInteractive.sentBytes', { bytes: formatByteSize(acceptedBytes) }));
    } else {
      const text = firstString(input, ['input', 'text']);
      if (text) parts.push(text.split('\n')[0]);
    }
    if (closed) parts.push(t('ai.workspace.tool.terminalInteractive.stdinClosed'));
    return parts.length > 0 ? parts.join(separator) : null;
  }
  if ((node.name === 'kill_process' || node.nativeName === 'kill_process') && !node.linkedBackgroundJob) {
    if (output?.terminationConfirmed === true || firstString(output, ['state']) === 'exited') {
      return t('ai.workspace.tool.terminalInteractive.terminated');
    }
    return t('ai.workspace.tool.terminalInteractive.signalSent');
  }
  return null;
}

function TerminalScreenSurface({
  payload,
  title,
  showCopyActions,
  scrollable,
  headerAction,
}: {
  readonly payload: TerminalScreenPayload;
  readonly title: string;
  readonly showCopyActions: boolean;
  readonly scrollable: boolean;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const headerTitle = payload.title || title;
  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="terminal-screen"
    >
      <ToolSurfaceHeader
        title={headerTitle}
        icon={SquareTerminalIcon}
        copyText={showCopyActions && payload.screenText ? payload.screenText : undefined}
        copyLabel={t('ai.workspace.tool.copyOutput')}
      >
        {payload.waitReason && (
          <Badge variant="outline" size="sm" className="font-normal text-muted-foreground">
            {payload.waitReason}
          </Badge>
        )}
        {payload.dimensions && (
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{payload.dimensions}</span>
        )}
        {payload.redacted && (
          <Badge variant="secondary" size="sm" className={BADGE_TONES.amber}>
            {t('ai.workspace.tool.terminalInteractive.redacted')}
          </Badge>
        )}
        {headerAction}
      </ToolSurfaceHeader>
      {payload.screenText ? (
        <ToolScrollArea className="max-h-65 min-w-0 max-w-full" scrollable={scrollable}>
          <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-detail-code ai-tool-text whitespace-pre-wrap [overflow-wrap:anywhere]')}>
            {bounded(payload.screenText)}
          </pre>
        </ToolScrollArea>
      ) : (
        <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground" data-terminal-screen-empty="">
          {t('ai.workspace.tool.terminalInteractive.emptyScreen')}
        </div>
      )}
    </div>
  );
}

const VIM_BRIDGE_TOOL_NAMES = new Set([
  'inspect_vim_buffer',
  'insert_vim_text',
  'save_vim_buffer',
  'close_vim_editor',
]);

function isVimBridgeTool(node: ToolNode): boolean {
  return VIM_BRIDGE_TOOL_NAMES.has(node.name) || (node.nativeName ? VIM_BRIDGE_TOOL_NAMES.has(node.nativeName) : false);
}

const VIM_OUTCOME_KEYS: Readonly<Record<string, LocaleKey>> = {
  observed: 'ai.workspace.tool.vim.outcome.observed',
  inserted: 'ai.workspace.tool.vim.outcome.inserted',
  saved: 'ai.workspace.tool.vim.outcome.saved',
  closed: 'ai.workspace.tool.vim.outcome.closed',
};

interface VimBridgePayload {
  readonly editor: string | null;
  readonly outcomeKey: LocaleKey | null;
  readonly path: string | null;
  readonly line: number | null;
  readonly lineCount: number | null;
  readonly modified: boolean;
  readonly readOnly: boolean;
  readonly insertedText: string | null;
}

function extractVimBridgePayload(node: ToolNode): VimBridgePayload | null {
  if (!isVimBridgeTool(node)) return null;
  const output = asRecord(node.output);
  const snapshot = asRecord(output?.snapshot);
  if (!snapshot) return null;
  const input = asRecord(node.input);
  const rawEditor = firstString(output, ['editor'])?.toLowerCase();
  const editor = rawEditor === 'neovim' ? 'Neovim' : rawEditor === 'vim' ? 'Vim' : rawEditor ?? null;
  const rawOutcome = firstString(output, ['outcome']);
  const outcomeKey = rawOutcome && VIM_OUTCOME_KEYS[rawOutcome] ? VIM_OUTCOME_KEYS[rawOutcome] : null;
  const insertedText = (node.name === 'insert_vim_text' || node.nativeName === 'insert_vim_text')
    ? firstString(input, ['text'])
    : null;
  return {
    editor,
    outcomeKey,
    path: firstString(snapshot, ['path']) ?? firstString(input, ['path']),
    line: firstNumber(snapshot, ['line']),
    lineCount: firstNumber(snapshot, ['lineCount']),
    modified: snapshot.modified === true,
    readOnly: snapshot.readOnly === true,
    insertedText,
  };
}

function localizedVimBridgeSummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  if (!isVimBridgeTool(node)) return null;
  const separator = t('ai.workspace.turnProcess.separator');
  const payload = extractVimBridgePayload(node);
  const path = payload?.path ?? firstString(asRecord(node.input), ['path']);
  const parts: string[] = [];
  if (path) parts.push(path);
  if (payload?.editor) parts.push(payload.editor);
  if (payload?.line !== null && payload?.line !== undefined) {
    parts.push(`L${payload.line}`);
  }
  return parts.length > 0 ? parts.join(separator) : null;
}

function VimBridgeSurface({
  payload,
  showCopyActions,
  scrollable,
  headerAction,
}: {
  readonly payload: VimBridgePayload;
  readonly showCopyActions: boolean;
  readonly scrollable: boolean;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="vim"
    >
      <ToolSurfaceHeader title={payload.path ?? payload.editor ?? 'Vim'}>
        {payload.editor && (
          <Badge variant="outline" size="sm" className="font-normal text-muted-foreground">
            {payload.editor}
          </Badge>
        )}
        {payload.outcomeKey && (
          <Badge variant="secondary" size="sm" className={BADGE_TONES.emerald}>
            {t(payload.outcomeKey)}
          </Badge>
        )}
        {payload.modified && (
          <Badge variant="secondary" size="sm" className={BADGE_TONES.amber}>
            {t('ai.workspace.tool.vim.modified')}
          </Badge>
        )}
        {payload.readOnly && (
          <Badge variant="outline" size="sm" className="font-normal text-muted-foreground">
            {t('ai.workspace.tool.vim.readOnly')}
          </Badge>
        )}
        {headerAction}
      </ToolSurfaceHeader>
      {payload.line !== null && payload.lineCount !== null && (
        <div className="px-3.5 py-2 font-sans text-xs text-muted-foreground">
          {t('ai.workspace.tool.vim.position', { line: payload.line, total: payload.lineCount })}
        </div>
      )}
      {payload.insertedText && (
        <div className={cn('min-w-0', payload.line !== null && payload.lineCount !== null && 'border-t border-border/50')}>
          <AiToolContentRegion text={showCopyActions ? payload.insertedText : undefined} label={t('ai.workspace.tool.copyInput')}>
            <ToolScrollArea className="max-h-48 min-w-0 max-w-full" scrollable={scrollable}>
              <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-detail-code ai-tool-text whitespace-pre-wrap [overflow-wrap:anywhere]')}>
                {bounded(payload.insertedText)}
              </pre>
            </ToolScrollArea>
          </AiToolContentRegion>
        </div>
      )}
    </div>
  );
}

function TrashSurface({ node, showCopyActions, scrollable, showInput, headerAction }: { readonly node: ToolNode; readonly showCopyActions: boolean; readonly scrollable: boolean; readonly showInput: boolean; readonly headerAction?: ReactNode }) {
  const { t } = useI18n();
  if (node.state !== 'succeeded') return <IoSurface node={node} compact={false} showCopyActions={showCopyActions} scrollable={scrollable} showInput={showInput} headerAction={headerAction} />;
  return (
    <div className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden" data-ai-tool-view="trash">
      <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground" role="note">
        {t('ai.workspace.tool.trashRecovery')}
      </div>
    </div>
  );
}

export function AiTrashRecoveryNotice() {
  const { t } = useI18n();
  return (
    <Alert variant="info" size="sm" role="note">
      <Trash2Icon aria-hidden="true" />
      <AlertDescription>{t('ai.workspace.tool.trashRecovery')}</AlertDescription>
    </Alert>
  );
}

export function AiToolExpandedContent({
  node,
  compact = false,
  showCopyActions = true,
  showInput = true,
  hideHeader = false,
  foldContext = false,
  scrollable = true,
  maxInitialRows,
  diffModel: precomputedDiff,
  diffCopyAction,
  headerAction,
}: {
  readonly node: ToolNode;
  readonly compact?: boolean;
  readonly showCopyActions?: boolean;
  readonly showInput?: boolean;
  readonly hideHeader?: boolean;
  readonly foldContext?: boolean;
  readonly scrollable?: boolean;
  readonly maxInitialRows?: number;
  readonly diffModel?: DiffModel;
  readonly diffCopyAction?: ReactNode;
  readonly headerAction?: ReactNode;
}) {
  const { t } = useI18n();
  const variant = classifyAiTool(node.name, node.nativeName);
  const diagnostic = failureOnly(node);
  if (diagnostic && !httpProbeTimeoutKind(diagnostic)) {
    return <FailureSurface node={node} diagnostic={diagnostic} showCopyActions={showCopyActions} scrollable={scrollable} headerAction={headerAction} />;
  }
  if (isDiagnosticTool(node)) {
    const { errorDetail } = unwrapDiagnosticEnvelope(node.output);
    if (errorDetail) {
      return <FailureSurface node={node} diagnostic={errorDetail} showCopyActions={showCopyActions} scrollable={scrollable} headerAction={headerAction} />;
    }
    const hostPayload = extractDiagnosticHostPayload(node);
    if (hostPayload) return <DiagnosticHostSurface payload={hostPayload} headerAction={headerAction} />;
    const servicePayload = extractDiagnosticServicePayload(node);
    if (servicePayload) return <DiagnosticServiceSurface payload={servicePayload} headerAction={headerAction} />;
    const logsPayload = extractDiagnosticLogsPayload(node);
    if (logsPayload) {
      return <DiagnosticLogsSurface payload={logsPayload} showCopyActions={showCopyActions} scrollable={scrollable} headerAction={headerAction} />;
    }
    const endpointPayload = extractDiagnosticEndpointPayload(node, t);
    if (endpointPayload) return <DiagnosticEndpointSurface payload={endpointPayload} headerAction={headerAction} />;
    if (node.state === 'failed' || node.state === 'rejected') {
      const fallbackDiagnostic = node.error || resultSummaryDiagnostic(node) || outputText(node);
      if (fallbackDiagnostic) {
        return <FailureSurface node={node} diagnostic={fallbackDiagnostic} showCopyActions={showCopyActions} scrollable={scrollable} headerAction={headerAction} />;
      }
    }
  }
  const vimPayload = node.state === 'succeeded' ? extractVimBridgePayload(node) : null;
  if (vimPayload) {
    return <VimBridgeSurface payload={vimPayload} showCopyActions={showCopyActions} scrollable={scrollable} headerAction={headerAction} />;
  }
  const terminalScreenPayload = node.state !== 'failed' && node.state !== 'rejected'
    ? extractTerminalScreenPayload(node, t)
    : null;
  if (terminalScreenPayload) {
    return (
      <TerminalScreenSurface
        payload={terminalScreenPayload}
        title={toolTitle(node, variant, t)}
        showCopyActions={showCopyActions}
        scrollable={scrollable}
        headerAction={headerAction}
      />
    );
  }
  if (isActionOnlyTerminalControl(node) && node.state !== 'failed' && node.state !== 'rejected' && node.state !== 'uncertain') {
    const actionSummary = localizedTerminalInteractiveSummary(node, t) ?? toolTitle(node, variant, t);
    return (
      <div className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden" data-ai-tool-view="terminal-action">
        <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground">{actionSummary}</div>
      </div>
    );
  }
  if (node.state === 'failed' || node.state === 'rejected') {
    const subagentAction = subagentToolAction(node.name, node.nativeName);
    const isStructuredControlTool = (
      isVimBridgeTool(node)
      || node.name === 'trash_file'
      || node.name === 'transfer_file' || node.nativeName === 'transfer_file'
      || node.name === 'skill' || node.nativeName === 'skill'
      || node.name === 'propose_skill' || node.nativeName === 'propose_skill'
      || node.name === 'record_host_facts' || node.nativeName === 'record_host_facts'
      || node.name === 'propose_memory' || node.nativeName === 'propose_memory'
      || node.name === 'recall_host_history' || node.nativeName === 'recall_host_history'
      || node.name === 'ask_user_question' || node.nativeName === 'ask_user_question'
      || node.name === 'request_user_action' || node.nativeName === 'request_user_action'
      || node.name === 'app_inspect' || node.nativeName === 'app_inspect'
      || node.name === 'app_navigate' || node.nativeName === 'app_navigate'
      || node.name === 'app_terminal' || node.nativeName === 'app_terminal'
      || node.name === 'app_session' || node.nativeName === 'app_session'
      || node.name === 'app_propose_action' || node.nativeName === 'app_propose_action'
      || Boolean(FLEET_TOOL_TITLE_KEYS[node.nativeName ?? node.name] ?? FLEET_TOOL_TITLE_KEYS[node.name])
      || subagentAction === 'inspect'
      || subagentAction === 'cancel'
    );
    if (isStructuredControlTool) {
      const fallbackDiagnostic = node.error || resultSummaryDiagnostic(node) || outputText(node);
      if (fallbackDiagnostic) {
        return <FailureSurface node={node} diagnostic={fallbackDiagnostic} showCopyActions={showCopyActions} scrollable={scrollable} headerAction={headerAction} />;
      }
    }
  }
  if (node.name === 'trash_file') return <TrashSurface node={node} showCopyActions={showCopyActions} scrollable={scrollable} showInput={showInput} headerAction={headerAction} />;
  const appInspectPayload = extractAppInspectPayload(node);
  if (appInspectPayload) {
    return <AppInspectSurface payload={appInspectPayload} scrollable={scrollable} headerAction={headerAction} />;
  }
  const transferPayload = node.state === 'succeeded' ? extractTransferFilePayload(node) : null;
  if (transferPayload) {
    return <TransferSurface payload={transferPayload} headerAction={headerAction} />;
  }
  const skillPayload = node.state === 'succeeded' ? extractLoadedSkillToolPayload(node) : null;
  if (skillPayload) {
    return <SkillToolSurface payload={skillPayload} showCopyActions={showCopyActions} scrollable={scrollable} />;
  }
  if ((node.name === 'skill' || node.nativeName === 'skill') && node.state === 'succeeded') {
    const skillText = node.summary?.trim() || localizedSkillToolSummary(node) || t('ai.workspace.tool.title.skill');
    return (
      <div className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden" data-ai-tool-view="skill">
        <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground">{skillText}</div>
      </div>
    );
  }
  const proposeSkillPayload = node.state === 'succeeded' ? extractProposeSkillPayload(node) : null;
  if (proposeSkillPayload) {
    return <ProposeSkillSurface payload={proposeSkillPayload} headerAction={headerAction} />;
  }
  const recordHostFactsPayload = node.state === 'succeeded' ? extractRecordHostFactsPayload(node) : null;
  if (recordHostFactsPayload) {
    return <RecordHostFactsSurface payload={recordHostFactsPayload} />;
  }
  const proposeMemoryPayload = node.state === 'succeeded' ? extractProposeMemoryPayload(node) : null;
  if (proposeMemoryPayload) {
    return <ProposeMemorySurface payload={proposeMemoryPayload} />;
  }
  const recallHostHistoryPayload = node.state === 'succeeded' ? extractRecallHostHistoryPayload(node) : null;
  if (recallHostHistoryPayload) {
    return <RecallHostHistorySurface payload={recallHostHistoryPayload} />;
  }
  const mcpPayload = extractMcpToolPayload(node, t);
  if (mcpPayload) {
    return (
      <McpSurface
        payload={mcpPayload}
        showCopyActions={showCopyActions}
        showInput={showInput}
        scrollable={scrollable}
        headerAction={headerAction}
      />
    );
  }
  if (variant === 'generic' && isOffloadedToolResultRecord(asRecord(node.output))) {
    return <StoredOutputSurface node={node} showCopyActions={showCopyActions} scrollable={scrollable} headerAction={headerAction} />;
  }
  switch (variant) {
    case 'terminal': return <TerminalSurface node={node} showCopyActions={showCopyActions} scrollable={scrollable} showInput={showInput} headerAction={headerAction} />;
    case 'read': return <ReadSurface node={node} showCopyActions={showCopyActions} showInput={showInput} scrollable={scrollable} maxInitialRows={maxInitialRows} headerAction={headerAction} />;
    case 'search': return <SearchSurface node={node} showCopyActions={showCopyActions} showInput={showInput} scrollable={scrollable} headerAction={headerAction} />;
    case 'web': return <WebSurface node={node} showCopyActions={showCopyActions} showInput={showInput} scrollable={scrollable} headerAction={headerAction} />;
    case 'write':
    case 'edit': return <DiffSurface node={node} compact={compact} model={precomputedDiff} showCopyActions={showCopyActions} scrollable={scrollable} copyAction={diffCopyAction} showInput={showInput} hideHeader={hideHeader} foldContext={foldContext} maxInitialRows={maxInitialRows} headerAction={headerAction} />;
    case 'code': return <CodeSurface node={node} showCopyActions={showCopyActions} scrollable={scrollable} showInput={showInput} headerAction={headerAction} />;
    case 'plan': return <PlanSurface node={node} compact={compact} showCopyActions={showCopyActions} scrollable={scrollable} showInput={showInput} headerAction={headerAction} />;
    case 'generic': return <IoSurface node={node} compact={compact} showCopyActions={showCopyActions} showInput={showInput} scrollable={scrollable} headerAction={headerAction} />;
  }
}

export const AiToolRow = memo(function AiToolRow({
  node,
  onOpenStoredOutput: _onOpenStoredOutput,
}: {
  readonly node: ToolNode;
  readonly onOpenStoredOutput?: (node: ToolNode, artifactId: string) => void;
}) {
  if (isSubagentDelegationTool(node.name, node.nativeName)) {
    return <AiSubagentToolCard node={node} />;
  }
  return <StandardAiToolRow node={node} />;
});

function toolGroupTargetLabel(node: ToolNode, variant: 'read' | 'search'): string | null {
  const input = asRecord(node.input);
  const raw = variant === 'read'
    ? firstString(input, ['path', 'file_path', 'filePath'])
    : firstString(input, ['query', 'pattern', 'path']);
  if (!raw) return null;
  const firstLine = raw.split('\n')[0]?.trim() ?? '';
  if (!firstLine) return null;
  if (variant === 'read') {
    const segments = firstLine.split(/[\\/]/u).filter(Boolean);
    return segments[segments.length - 1] ?? firstLine;
  }
  return firstLine;
}

export const AiToolGroupRow = memo(function AiToolGroupRow({
  tools,
  onOpenStoredOutput,
}: {
  readonly tools: readonly ToolNode[];
  readonly onOpenStoredOutput?: (node: ToolNode, artifactId: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const { readCount, searchCount, totalDurationMs, preview } = useMemo(() => {
    let reads = 0;
    let searches = 0;
    let duration = 0;
    let hasDuration = false;
    const labels: string[] = [];
    const seen = new Set<string>();
    for (const tool of tools) {
      const variant = classifyAiTool(tool.name, tool.nativeName) === 'search' ? 'search' : 'read';
      if (variant === 'search') searches += 1;
      else reads += 1;
      if (tool.durationMs !== null) {
        duration += Math.max(0, tool.durationMs);
        hasDuration = true;
      }
      if (labels.length < 2) {
        const label = toolGroupTargetLabel(tool, variant);
        if (label && !seen.has(label)) {
          seen.add(label);
          labels.push(label);
        }
      }
    }
    return {
      readCount: reads,
      searchCount: searches,
      totalDurationMs: hasDuration ? duration : null,
      preview: labels.length > 0 ? labels.join(', ') : null,
    };
  }, [tools]);

  const kind: 'explored' | 'read' | 'search' = readCount > 0 && searchCount > 0
    ? 'explored'
    : searchCount > 0
      ? 'search'
      : 'read';
  const Icon = kind === 'search' ? SearchIcon : kind === 'read' ? FileTextIcon : FileSearchIcon;
  const title = t(`ai.workspace.toolGroup.title.${kind}` as LocaleKey);
  const countText = kind === 'explored'
    ? [
        readCount === 1
          ? t('ai.workspace.toolGroup.mixedReadSingle')
          : t('ai.workspace.toolGroup.mixedRead', { count: readCount }),
        searchCount === 1
          ? t('ai.workspace.toolGroup.mixedSearchSingle')
          : t('ai.workspace.toolGroup.mixedSearch', { count: searchCount }),
      ].join(t('ai.workspace.toolGroup.partSeparator'))
    : kind === 'read'
      ? t('ai.workspace.toolGroup.readCount', { count: readCount })
      : t('ai.workspace.toolGroup.searchCount', { count: searchCount });
  const summary = kind !== 'explored' && preview
    ? `${countText}${t('ai.workspace.turnProcess.separator')}${preview}`
    : countText;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div
        className="ai-tool-group ai-tool-row-root flex min-w-0 flex-col"
        data-tool-group=""
        data-tool-group-count={tools.length}
        data-tool-state="succeeded"
        data-expanded={open || undefined}
      >
        <CollapsibleTrigger
          render={(
            <button
              type="button"
              className={AI_TOOL_ROW_CLASS}
              data-ai-node-action=""
              aria-expanded={open}
              aria-label={`${title}: ${summary}`}
            />
          )}
        >
          <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
            <Icon />
            <ChevronDownIcon className="ai-disclosure-chevron" />
          </span>
          <span className={AI_DISCLOSURE_TITLE_CLASS}>{title}</span>
          <span className={AI_DISCLOSURE_SEPARATOR_CLASS} aria-hidden="true" />
          <span className={AI_DISCLOSURE_SUMMARY_CLASS}>
            {summary}
          </span>
          {totalDurationMs !== null && (
            <span className="ai-tool-meta ml-2 inline-flex shrink-0 items-baseline gap-2 whitespace-nowrap">
              <span className="ai-tool-duration">{formatToolDuration(totalDurationMs, t)}</span>
            </span>
          )}
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="ai-tool-group-body ml-2 flex min-w-0 max-w-[calc(100%-8px)] flex-col gap-1 border-l pt-1 pb-0.5 pl-2.5">
            {tools.map((tool) => (
              <AiToolRow key={tool.key} node={tool} onOpenStoredOutput={onOpenStoredOutput} />
            ))}
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
});

function extractAppActionFromToolOutput(node: ToolNode): {
  readonly action: AppUiAction;
  readonly actionId: string | null;
  readonly labelKey: LocaleKey;
  readonly linkedSessionId: string | null;
  readonly initialSessionStatus: AgentSessionRuntimeStatus | null;
} | null {
  if (node.state !== 'succeeded') return null;
  if (
    node.name !== 'app_navigate'
    && node.name !== 'app_propose_action'
    && node.name !== 'app_terminal'
    && node.name !== 'app_session'
  ) {
    return null;
  }
  const record = asRecord(node.output);
  let action = asRecord(record?.action);
  let fallbackStatus: AgentSessionRuntimeStatus | null = null;
  if (!action && node.name === 'app_session') {
    const sessionAction = typeof record?.sessionAction === 'string' ? record.sessionAction : null;
    if (sessionAction === 'readResult') {
      const result = asRecord(record?.result);
      const id = typeof result?.sessionId === 'string' ? result.sessionId : null;
      if (id) {
        action = { type: 'openAgentSession', agentSessionId: id };
        const st = typeof result?.status === 'string' ? result.status : null;
        if (st === 'running' || st === 'waiting' || st === 'idle' || st === 'completed' || st === 'failed' || st === 'cancelled') {
          fallbackStatus = st;
        }
      }
    } else if ((sessionAction === 'status' || sessionAction === 'wait') && Array.isArray(record?.sessions)) {
      const entries = record.sessions.map((item) => asRecord(item)).filter((item): item is Record<string, unknown> => Boolean(item));
      const primary = entries.find((item) => item.status === 'waiting' || typeof item.waitingReason === 'string') ?? entries[0];
      const id = typeof primary?.sessionId === 'string' ? primary.sessionId : null;
      if (id) {
        action = { type: 'openAgentSession', agentSessionId: id };
        const st = typeof primary?.status === 'string' ? primary.status : null;
        if (st === 'running' || st === 'waiting' || st === 'idle' || st === 'completed' || st === 'failed' || st === 'cancelled') {
          fallbackStatus = st;
        }
      }
    }
  }
  if (!action || typeof action.type !== 'string') return null;
  const actionId = typeof record?.actionId === 'string' && record.actionId.length > 0
    ? record.actionId
    : null;
  const labelKey: LocaleKey = node.name === 'app_propose_action' || action.type === 'openProposalDraft'
    ? 'ai.workspace.appAction.openDraft'
    : node.name === 'app_session' || action.type === 'openAgentSession'
      ? 'ai.workspace.appAction.openSession'
      : node.name === 'app_terminal'
        ? 'ai.workspace.appAction.openTerminal'
        : 'ai.workspace.appAction.open';
  const linkedSessionId = action.type === 'openAgentSession' && typeof action.agentSessionId === 'string'
    ? action.agentSessionId
    : null;
  const initialSessionStatus: AgentSessionRuntimeStatus | null = linkedSessionId
    ? (fallbackStatus ?? (record?.started === true ? 'running' : record?.requiresManualStart === true ? 'idle' : null))
    : null;
  return {
    action: action as unknown as AppUiAction,
    actionId,
    labelKey,
    linkedSessionId,
    initialSessionStatus,
  };
}

function notifyAppActionToast(message: string, variant: 'info' | 'error'): void {
  const toastStore = useToastStore.getState();
  if (toastStore.toasts.some((toast) => toast.message === message && toast.variant === variant)) {
    return;
  }
  toastStore.addToast(message, variant);
}

const NOOP_APP_ACTION_SUBSCRIBE = () => () => {};
const ZERO_APP_ACTION_SNAPSHOT = () => 0;

function AppActionInlineBar({
  action,
  actionId,
  labelKey,
  linkedSessionId,
  initialSessionStatus,
}: {
  readonly action: AppUiAction;
  readonly actionId: string | null;
  readonly labelKey: LocaleKey;
  readonly linkedSessionId: string | null;
  readonly initialSessionStatus: AgentSessionRuntimeStatus | null;
}) {
  const { t } = useI18n();
  const liveStatus = useLinkedAgentSessionStatus(linkedSessionId, initialSessionStatus);
  const isConnectTerminalAction = action.type === 'connectTerminalProfile';
  const terminalSessions = useTerminalStore((state) => (
    isConnectTerminalAction ? state.sessions : null
  ));
  useSyncExternalStore(
    isConnectTerminalAction ? subscribeAppActionTerminalLinks : NOOP_APP_ACTION_SUBSCRIBE,
    isConnectTerminalAction ? getAppActionTerminalLinksVersion : ZERO_APP_ACTION_SNAPSHOT,
    isConnectTerminalAction ? getAppActionTerminalLinksVersion : ZERO_APP_ACTION_SNAPSHOT,
  );
  const connectTerminalTarget = isConnectTerminalAction
    ? resolveConnectTerminalTarget(action.profileId, actionId ?? undefined, terminalSessions ?? undefined)
    : null;
  const effectiveLabelKey: LocaleKey = connectTerminalTarget
    ? (connectTerminalTarget.session
      ? 'ai.workspace.appAction.goToTerminal'
      : connectTerminalTarget.hasRecordedLink
        ? 'ai.workspace.appAction.reconnectTerminal'
        : 'ai.workspace.appAction.openTerminal')
    : liveStatus === 'waiting' && action.type === 'openAgentSession'
      ? 'ai.workspace.appAction.reviewSession'
      : labelKey;
  const handleClick = () => {
    const result = dispatchAppAction(action, {
      source: 'user',
      linkActionId: actionId ?? undefined,
    });
    if (result.status === 'targetNotFound') {
      notifyAppActionToast(
        t(action.type === 'focusTerminal' ? 'appAction.terminalNotFound' : 'appAction.targetNotFound'),
        'info',
      );
      return;
    }
    if (result.status === 'invalidPayload') {
      notifyAppActionToast(t('appAction.invalidPayload'), 'error');
      return;
    }
    if (result.status === 'applied' && result.alreadyInView) {
      notifyAppActionToast(
        (action.type === 'focusTerminal' || action.type === 'connectTerminalProfile') && result.targetLabel
          ? t('appAction.alreadyFocusedTerminal', { title: result.targetLabel })
          : t('appAction.alreadyInView'),
        'info',
      );
    }
  };
  return (
    <div className="flex shrink-0 items-center gap-2" data-app-action-card="">
      {liveStatus && (
        <span
          className="ai-subagent-row-meta inline-flex shrink-0 items-center gap-1 whitespace-nowrap"
          data-state={liveStatus}
          data-app-session-status={liveStatus}
        >
          {liveStatus === 'running' && (
            <LoaderCircleIcon className="size-3 shrink-0 animate-spin" aria-hidden="true" />
          )}
          <span>{t(`ai.workspace.appAction.sessionStatus.${liveStatus}` as LocaleKey)}</span>
        </span>
      )}
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="ai-tool-app-action shrink-0"
        onClick={handleClick}
      >
        <span>{t(effectiveLabelKey)}</span>
        <ArrowUpRightIcon aria-hidden="true" />
      </Button>
    </div>
  );
}

const StandardAiToolRow = memo(function StandardAiToolRow({
  node,
}: {
  readonly node: ToolNode;
}) {
  const { t } = useI18n();
  const variant = classifyAiTool(node.name, node.nativeName);
  const liveOutput = useToolLiveOutput(node.sessionId, node.callId, variant === 'terminal' && node.state === 'running');
  const [disclosure, setDisclosure] = useState<{ open?: boolean; recoveryKey?: string }>({});
  const autoOpenedRef = useRef(false);
  if (variant === 'terminal' && node.state === 'running' && liveOutput !== null && disclosure.open === undefined) {
    autoOpenedRef.current = true;
  }
  const hasManualChoice = disclosure.open !== undefined && disclosure.recoveryKey === node.recoveredByToolKey;
  const open = hasManualChoice
    ? Boolean(disclosure.open)
    : (autoOpenedRef.current && !node.recoveredByToolKey);
  const setOpen = (next: boolean) => setDisclosure({ open: next, recoveryKey: node.recoveredByToolKey });
  const subagentAction = subagentToolAction(node.name, node.nativeName);
  const subagentContext = subagentAction ? use(AiSubagentContext) : null;
  const isQuestionTool = node.name === 'ask_user_question'
    || node.nativeName === 'ask_user_question'
    || node.name === 'request_user_action'
    || node.nativeName === 'request_user_action';
  const Icon = subagentAction
    ? NetworkIcon
    : node.name === 'trash_file'
      ? Trash2Icon
      : node.name === 'inspect_host' || node.nativeName === 'inspect_host'
        ? ServerIcon
        : node.name === 'inspect_service' || node.nativeName === 'inspect_service'
          ? ActivityIcon
          : node.name === 'query_logs' || node.nativeName === 'query_logs'
            ? FileTextIcon
            : node.name === 'diagnose_endpoint' || node.nativeName === 'diagnose_endpoint'
              ? GlobeIcon
              : isQuestionTool
                ? CircleHelpIcon
                : iconFor(variant);
  const displayState = isPreparationValidationFailure(node) ? 'failed' : node.state;
  const stateKey = `ai.workspace.tool.${displayState}` as LocaleKey;
  const subagentSummary = (subagentAction === 'inspect' || subagentAction === 'cancel')
    && !node.recoveredByToolKey
    && node.state !== 'uncertain'
    && node.state !== 'failed'
    && node.state !== 'rejected'
    ? extractSubagentToolSummary(
        node,
        subagentContext?.lineage ?? null,
        subagentContext?.toolChildSessionIds ?? EMPTY_SUBAGENT_ID_MAP,
      )
    : null;
  const readableSubagentTitle = subagentSummary
    && subagentSummary.title.trim() !== ''
    && subagentSummary.title !== subagentSummary.childSessionId
    && subagentSummary.title !== node.name
    && subagentSummary.title !== node.nativeName
    && subagentSummary.title !== 'Agent orchestration'
    ? subagentSummary.title
    : null;
  const linkedJob = node.linkedBackgroundJob;
  const linkedJobSummary = linkedJob
    ? node.state === 'running'
      ? t('ai.workspace.tool.running')
      : linkedJob.observedState === 'exited' && linkedJob.exitCode !== null && linkedJob.exitCode !== 0
        ? t('ai.workspace.tool.exitCode', { code: linkedJob.exitCode })
        : linkedJob.observedState === 'exited'
          ? t('ai.workspace.tool.backgroundJob.completed')
          : linkedJob.observedState === 'running'
            ? t('ai.workspace.tool.execution.running')
            : linkedJob.observedState === 'rejected'
              ? t('ai.workspace.tool.execution.notStarted')
              : linkedJob.observedState === 'uncertain'
                ? t('ai.workspace.tool.uncertain')
                : t(stateKey)
    : null;
  const summary = linkedJobSummary
    ?? (subagentSummary
      ? readableSubagentTitle ?? subagentRoleLabel(subagentSummary.role, t)
      : toolDisplaySummary(node, t));
  const hasError = !node.recoveredByToolKey && (node.state === 'failed' || node.state === 'rejected');
  const terminalNonZeroExitCode = variant === 'terminal' && !hasError && node.state === 'succeeded'
    ? (() => {
        const outputRec = asRecord(node.output);
        const jobRec = asRecord(outputRec?.job);
        const code = node.backgroundJob
          ? node.backgroundJob.exitCode
          : firstNumber(jobRec ?? outputRec, ['exitCode', 'exit_code', 'code']);
        return code !== null && code !== 0 ? code : null;
      })()
    : null;
  const statusLabel = hasError ? t(stateKey) : null;
  const showStatusLabel = Boolean(statusLabel && summary !== statusLabel);
  const title = linkedJob
    ? t(linkedJob.action === 'kill' ? 'ai.workspace.tool.title.stopBackgroundJob' : 'ai.workspace.tool.title.checkBackgroundJob')
    : toolTitle(node, variant, t);
  const model = useMemo(() => variant === 'write' || variant === 'edit' ? diffModel(node) : null, [node, variant]);
  const changeStat = model && !isUnexecutedRejectedTool(node) ? diffStat(model) : null;
  const appActionCard = useMemo(() => extractAppActionFromToolOutput(node), [node]);
  const inlineMemoryProposal = useMemo(
    () => (node.state === 'succeeded' ? extractProposeMemoryPayload(node) : null),
    [node],
  );
  const summaryRef = useRef<HTMLSpanElement>(null);
  const [isSummaryTruncated, setIsSummaryTruncated] = useState(false);
  const updateSummaryTruncation = useCallback(() => {
    if (open) {
      setIsSummaryTruncated(false);
      return;
    }
    const element = summaryRef.current;
    if (!element) return;
    const nextIsTruncated = element.scrollWidth > element.clientWidth;
    setIsSummaryTruncated((current) => (current === nextIsTruncated ? current : nextIsTruncated));
  }, [open]);

  useLayoutEffect(() => {
    if (open) {
      setIsSummaryTruncated(false);
      return;
    }
    updateSummaryTruncation();
    const element = summaryRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateSummaryTruncation);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, summary, updateSummaryTruncation]);

  const isActionOnlyAppControl = (
    node.name === 'app_navigate' || node.nativeName === 'app_navigate'
    || node.name === 'app_terminal' || node.nativeName === 'app_terminal'
    || node.name === 'app_session' || node.nativeName === 'app_session'
    || node.name === 'app_propose_action' || node.nativeName === 'app_propose_action'
  );
  const isFleetTool = Boolean(FLEET_TOOL_TITLE_KEYS[node.nativeName ?? node.name] ?? FLEET_TOOL_TITLE_KEYS[node.name]);
  const isSubagentControlTool = subagentAction === 'inspect' || subagentAction === 'cancel';
  const isActionOnlyTerminal = isActionOnlyTerminalControl(node);
  const isPendingStructuredTool = (
    (node.name === 'app_inspect' || node.nativeName === 'app_inspect'
      || node.name === 'transfer_file' || node.nativeName === 'transfer_file'
      || node.name === 'probe_http' || node.nativeName === 'probe_http'
      || node.name === 'skill' || node.nativeName === 'skill'
      || node.name === 'propose_skill' || node.nativeName === 'propose_skill'
      || node.name === 'record_host_facts' || node.nativeName === 'record_host_facts'
      || node.name === 'propose_memory' || node.nativeName === 'propose_memory'
      || node.name === 'recall_host_history' || node.nativeName === 'recall_host_history'
      || node.name === 'call_mcp_tool' || node.nativeName === 'call_mcp_tool'
      || node.name === 'trash_file' || node.nativeName === 'trash_file'
      || isQuestionTool
      || isDiagnosticTool(node)
      || isVimBridgeTool(node)
      || node.name === 'read_terminal' || node.nativeName === 'read_terminal'
      || node.name === 'wait_terminal' || node.nativeName === 'wait_terminal')
    && (node.state === 'preparing' || node.state === 'running' || node.state === 'approval')
  );
  const isStaticStatusRow = !hasError
    && node.state !== 'uncertain'
    && (((isActionOnlyAppControl || isSubagentControlTool || isFleetTool || isActionOnlyTerminal)
      && (node.state === 'succeeded' || node.state === 'preparing' || node.state === 'running' || node.state === 'approval'))
      || isPendingStructuredTool);

  if (linkedJob && !hasError && node.state !== 'uncertain') {
    return (
      <div
        className="ai-tool-row-root flex min-w-0 flex-col"
        data-tool-state={node.state}
        data-tool-variant={variant}
        data-tool-linked-background-job={linkedJob.processHandle}
      >
        <span className="sr-only" role="status">{t(stateKey)}</span>
        <div className={AI_TOOL_ROW_CLASS}>
          <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
            {node.state === 'running' ? <LoaderCircleIcon className="animate-spin" /> : <Icon />}
          </span>
          <span className={AI_DISCLOSURE_TITLE_CLASS}>{title}</span>
          <span className={AI_DISCLOSURE_SEPARATOR_CLASS} aria-hidden="true" />
          <span className={AI_DISCLOSURE_SUMMARY_CLASS}>{summary}</span>
          {node.durationMs !== null && (
            <span className="ai-tool-meta ml-2 inline-flex shrink-0 items-baseline gap-2 whitespace-nowrap">
              <span className="ai-tool-duration">{formatToolDuration(node.durationMs, t)}</span>
            </span>
          )}
        </div>
      </div>
    );
  }
  if (isStaticStatusRow) {
    const staticRow = (
      <Tooltip disabled={!isSummaryTruncated} disableHoverablePopup>
        <TooltipTrigger
          render={(
            <div
              className={cn(
                AI_TOOL_ROW_CLASS,
                appActionCard && 'w-auto min-w-44 flex-1',
              )}
              data-ai-tool-static=""
            />
          )}
          onMouseEnter={updateSummaryTruncation}
          onFocus={updateSummaryTruncation}
        >
          <span className="ai-tool-row-main flex min-w-0 flex-1 items-center">
            <span className="inline-flex h-6 shrink-0 items-center align-top whitespace-nowrap">
              <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
                {node.state === 'running' || node.state === 'preparing'
                  ? <LoaderCircleIcon className="animate-spin" />
                  : node.state === 'approval'
                    ? <ShieldAlertIcon />
                    : <Icon />}
              </span>
              <span className={AI_DISCLOSURE_TITLE_CLASS}>{title}</span>
              <span className={AI_DISCLOSURE_SEPARATOR_CLASS} aria-hidden="true" />
            </span>
            <span ref={summaryRef} className={AI_DISCLOSURE_SUMMARY_CLASS}>
              {summary}
            </span>
          </span>
          {node.durationMs !== null && (
            <span className="ai-tool-meta ml-2 inline-flex shrink-0 items-baseline gap-2 whitespace-nowrap">
              <span className="ai-tool-duration">{formatToolDuration(node.durationMs, t)}</span>
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent
          anchor={summaryRef}
          side="top"
          align="start"
          className="max-w-sm whitespace-pre-wrap [overflow-wrap:anywhere] break-normal"
        >
          {summary}
        </TooltipContent>
      </Tooltip>
    );
    return (
      <div
        className="ai-tool-row-root flex min-w-0 flex-col"
        data-tool-state={node.state}
        data-tool-variant={variant}
        data-tool-static="true"
      >
        <span className="sr-only" role="status">{t(stateKey)}</span>
        {appActionCard ? (
          <div className="flex min-h-6 w-full min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
            {staticRow}
            <AppActionInlineBar
              action={appActionCard.action}
              actionId={appActionCard.actionId}
              labelKey={appActionCard.labelKey}
              linkedSessionId={appActionCard.linkedSessionId}
              initialSessionStatus={appActionCard.initialSessionStatus}
            />
          </div>
        ) : staticRow}
      </div>
    );
  }
  const collapsibleTrigger = (
    <CollapsibleTrigger
      render={(
        <button
          type="button"
          className={cn(
            AI_TOOL_ROW_CLASS,
            open && 'items-start',
            appActionCard && 'w-auto min-w-44 flex-1',
          )}
          data-ai-node-action=""
          aria-label={`${title}: ${summary}${changeStat ? ` ${changeStat}` : ''}`}
        />
      )}
    >
      <span
        className={open
          ? 'ai-tool-row-main block min-w-0 flex-1 pl-1 -indent-1 leading-6 [overflow-wrap:anywhere]'
          : 'ai-tool-row-main flex min-w-0 flex-1 items-center'}
      >
        <span className="inline-flex h-6 shrink-0 items-center align-top indent-0 whitespace-nowrap">
          <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
            {node.state === 'uncertain' ? <CircleHelpIcon /> : hasError
              ? <span className={AI_STATE_DOT_CLASS} data-state="failed" />
              : node.state === 'approval'
                ? <ShieldAlertIcon />
                : <Icon />}
            <ChevronDownIcon className="ai-disclosure-chevron" />
          </span>
          <span className={AI_DISCLOSURE_TITLE_CLASS}>{title}</span>
          <span className={AI_DISCLOSURE_SEPARATOR_CLASS} aria-hidden="true" />
        </span>
        <span
          ref={summaryRef}
          className={open
            ? 'ai-disclosure-summary inline whitespace-normal [overflow-wrap:anywhere]'
            : AI_DISCLOSURE_SUMMARY_CLASS}
          data-error={hasError || undefined}
          data-summary-expanded={open || undefined}
        >
          {summary}
        </span>
      </span>
      {(changeStat || showStatusLabel || terminalNonZeroExitCode !== null || node.durationMs !== null) && (
        <span className={cn('ai-tool-meta ml-2 inline-flex shrink-0 items-baseline gap-2 whitespace-nowrap', open && 'pt-0.5')}>
          {changeStat && <span className="ai-tool-diff-stat">{changeStat}</span>}
          {showStatusLabel && (
            <span className="ai-subagent-row-meta" data-state="failed">{statusLabel}</span>
          )}
          {terminalNonZeroExitCode !== null && (
            <span className="ai-terminal-exit shrink-0" data-slot="ai-tool-row-exit-code">
              {t('ai.workspace.tool.exitCode', { code: terminalNonZeroExitCode })}
            </span>
          )}
          {node.durationMs !== null && (
            <span className="ai-tool-duration">{formatToolDuration(node.durationMs, t)}</span>
          )}
        </span>
      )}
    </CollapsibleTrigger>
  );
  const trigger = (
    <Tooltip disabled={open || !isSummaryTruncated} disableHoverablePopup>
      <TooltipTrigger
        render={collapsibleTrigger}
        onMouseEnter={updateSummaryTruncation}
        onFocus={updateSummaryTruncation}
      />
      <TooltipContent
        anchor={summaryRef}
        side="top"
        align="start"
        className="max-w-sm whitespace-pre-wrap [overflow-wrap:anywhere] break-normal"
      >
        {summary}
      </TooltipContent>
    </Tooltip>
  );
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div
        className="ai-tool-row-root flex min-w-0 flex-col"
        data-tool-state={node.state}
        data-tool-recovered={Boolean(node.recoveredByToolKey) || undefined}
        data-tool-variant={variant}
        data-tool-fallback={variant === 'generic' || undefined}
      >
        <span className="sr-only" role="status">
          {t(node.recoveredByToolKey
            ? (node.name === 'read_tool_result' ? 'ai.workspace.tool.recovered' : 'ai.workspace.tool.retryRecovered')
            : stateKey)}
        </span>
        {appActionCard ? (
          <div className={cn('flex min-h-6 w-full min-w-0 flex-wrap justify-end gap-x-2 gap-y-1', open ? 'items-start' : 'items-center')}>
            {trigger}
            <AppActionInlineBar
              action={appActionCard.action}
              actionId={appActionCard.actionId}
              labelKey={appActionCard.labelKey}
              linkedSessionId={appActionCard.linkedSessionId}
              initialSessionStatus={appActionCard.initialSessionStatus}
            />
          </div>
        ) : trigger}
        {inlineMemoryProposal && !open && (
          <ProposeMemoryInlineCard payload={inlineMemoryProposal} />
        )}
        <CollapsibleContent>
          <div className="ai-tool-body flex min-w-0 max-w-full flex-col">
            <AiToolExpandedContent
              node={node}
              compact
              diffModel={model ?? undefined}
            />
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
});

function formatToolDuration(
  durationMs: number,
  t: (key: LocaleKey, values?: Record<string, string | number>) => string,
): string {
  const safeMs = Math.max(0, durationMs);
  if (safeMs < 1_000) return t('ai.workspace.durationMs', { duration: Math.round(safeMs) });
  const seconds = safeMs < 10_000
    ? Math.round(safeMs / 100) / 10
    : Math.round(safeMs / 1_000);
  return seconds < 60
    ? t('ai.workspace.duration.seconds', { seconds })
    : t('ai.workspace.duration.minutes', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
}

export function ToolStateIcon({ node }: { readonly node: ToolNode }) {
  if (node.state === 'uncertain') return <CircleHelpIcon aria-hidden="true" />;
  if (node.state === 'succeeded') return <CheckIcon aria-hidden="true" />;
  if (node.state === 'approval') return <ShieldAlertIcon aria-hidden="true" />;
  if (node.state === 'failed' || node.state === 'rejected') {
    return <span className={AI_STATE_DOT_CLASS} data-state="failed" aria-hidden="true" />;
  }
  return <BracesIcon aria-hidden="true" />;
}

export function toolOutputForCopy(node: ToolNode): string {
  const diagnostic = failureOnly(node);
  if (diagnostic) return diagnostic;
  const output = outputText(node);
  return classifyAiTool(node.name, node.nativeName) === 'terminal' ? renderTerminalTranscript(output) : output;
}
