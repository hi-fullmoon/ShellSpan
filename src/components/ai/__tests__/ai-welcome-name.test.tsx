import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { AiWorkspaceRoot } from '../workspace/ai-workspace-root';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';

afterEach(() => {
  cleanup();
  useAppStore.getState().setProfileName('');
});

it.each([
  ['zh-CN', 'terminal', 'agent', '你想完成什么任务？', '小明，你想完成什么任务？'],
  ['en-US', 'terminal', 'agent', 'What would you like to accomplish?', '小明, what would you like to accomplish?'],
  ['zh-CN', 'workbench', 'ask', '有什么想问的？', '小明，有什么想问的？'],
  ['en-US', 'workbench', 'ask', 'What would you like to ask?', '小明, what would you like to ask?'],
  ['zh-CN', 'workbench', 'agent', '开始通用与编排任务', '小明，开始通用与编排任务'],
  ['en-US', 'workbench', 'agent', 'Start a general or orchestration task', '小明, start a general or orchestration task'],
] as const)('updates the %s %s (%s) welcome title when the configured nickname changes', async (locale, scope, mode, plain, personalized) => {
  useAppStore.setState({ locale, profileName: '' });
  await initI18n(locale);
  render(<AiWorkspaceRoot scope={scope} mode={mode} view={null} />);
  expect(screen.getByText(plain)).toBeVisible();

  act(() => useAppStore.getState().setProfileName('  小明  '));
  expect(screen.getByText(personalized)).toBeVisible();
  expect(screen.queryByText(plain)).not.toBeInTheDocument();

  act(() => useAppStore.getState().setProfileName('   '));
  expect(screen.getByText(plain)).toBeVisible();
  expect(screen.queryByText(personalized)).not.toBeInTheDocument();
});
