import { beforeEach, describe, expect, it } from 'vitest';

import {
  approvalToolActionLabel,
  approvalToolShortLabel,
  formatApprovalDetail,
  formatRuntimeStatusDetail,
  isAutomaticApprovalReason,
  isInternalApprovalReason,
  isInternalRuntimeStatusReason,
} from '@/lib/ai/approval-presentation';
import { initI18n, t } from '@/locales';

describe('approval-presentation', () => {
  beforeEach(async () => {
    await initI18n('zh-CN');
  });

  it('recognizes automatic policy authorization reasons and suppresses internal machine codes', () => {
    for (const reason of [
      'nativePolicyAutoApproved',
      'frozenSkillsReadAuthorized',
      'sessionRuntimeAuthorized',
      'sessionToolResultReadAuthorized',
      'orchestrationCapabilityAuthorized',
    ]) {
      expect(isAutomaticApprovalReason(reason)).toBe(true);
      expect(isInternalApprovalReason(reason)).toBe(true);
      expect(formatApprovalDetail({ status: 'approved', prompt: null, reason }, t)).toBeNull();
    }

    expect(formatApprovalDetail({
      status: 'requested',
      prompt: null,
      reason: 'nativePolicyRequiresApproval',
    }, t)).toBeNull();
    expect(formatApprovalDetail({
      status: 'approved',
      prompt: null,
      reason: 'nativeApprovalCommitted',
    }, t)).toBeNull();
    expect(formatApprovalDetail({
      status: 'expired',
      prompt: null,
      reason: 'Native approval expired before the decision was committed',
    }, t)).toBeNull();
    expect(formatApprovalDetail({
      status: 'cancelled',
      prompt: null,
      reason: 'Agent stopped before native dispatch',
    }, t)).toBeNull();
    expect(formatApprovalDetail({
      status: 'rejected',
      prompt: null,
      reason: 'Native approval was rejected',
    }, t)).toBeNull();
  });

  it('localizes machine approval prompts, hides opaque UUIDs, and preserves user rejection notes', () => {
    expect(formatApprovalDetail({
      status: 'requested',
      prompt: 'Allow exec_command on prod-web-01 for Session task task-1?\n\nNative effect: StateChange',
      reason: 'nativePolicyRequiresApproval',
    }, t)).toBe('运行命令 · prod-web-01');

    expect(formatApprovalDetail({
      status: 'expired',
      prompt: 'Allow search_text on terminal-93323d4c-62dc-4960-a227-bb46c5112233 for Session task task-1?',
      reason: 'Approval expired',
    }, t)).toBe('搜索文件名或文件内容');

    expect(formatApprovalDetail({
      status: 'rejected',
      prompt: 'Allow exec_command on prod-web-01 for Session task task-1?',
      reason: 'Native approval was rejected: 先只读检查，不要重启',
    }, t)).toBe('运行命令 · prod-web-01 · 先只读检查，不要重启');

    expect(formatApprovalDetail({
      status: 'rejected',
      prompt: null,
      reason: 'Native approval was rejected: 仅预览即可',
    }, t)).toBe('仅预览即可');

    expect(formatApprovalDetail({
      status: 'cancelled',
      prompt: null,
      reason: 'Permission mode changed to Plan; no operation was dispatched.',
    }, t)).toBe(t('ai.error.planModeReadOnly'));

    expect(formatApprovalDetail({
      status: 'requested',
      prompt: 'Allow me on Tuesday?',
      reason: null,
    }, t)).toBe('Allow me on Tuesday?');
  });

  it('localizes non-command tool labels for approval panels and session allow rules', () => {
    expect(approvalToolActionLabel('transfer_file', t)).toBe(t('ai.workspace.tool.title.transferFile'));
    expect(approvalToolActionLabel('inspect_service', t)).toBe(t('ai.workspace.tool.title.inspectService'));
    expect(approvalToolActionLabel('apply_patch', t)).toBe(t('ai.workspace.approval.action.editFile'));
    expect(approvalToolActionLabel('save_vim_buffer', t, { detailedVim: true })).toBe(
      t('ai.workspace.approval.action.saveVimBuffer'),
    );
    expect(approvalToolShortLabel('write_file', t)).toBe(t('ai.workspace.approval.action.writeFile'));
    expect(approvalToolShortLabel('git status', t)).toBeNull();
  });

  it('filters internal runtime status codes while translating known failures and preserving readable text', () => {
    for (const reason of [
      'toolBoundaryResolved',
      'waitingForUserQuestion',
      'waitingForSkillProposal',
      'toolApprovalPending',
      'recoveryResumed',
      'reconciliationCompleted',
      'cancelled by user',
      'CUSTOM_INTERNAL_CODE',
    ]) {
      expect(isInternalRuntimeStatusReason(reason)).toBe(true);
      expect(formatRuntimeStatusDetail(reason, t)).toBeNull();
    }

    expect(formatRuntimeStatusDetail('stepLimitExceeded: maximum 24 Steps per Turn', t, { isFailure: true }))
      .toBe(t('ai.error.stepLimitExceeded', { maximum: 24 }));
    expect(formatRuntimeStatusDetail('Connection dropped', t, { isFailure: true }))
      .toBe(t('ai.error.connection'));
    expect(formatRuntimeStatusDetail('Service health check finished', t))
      .toBe('Service health check finished');
  });
});
