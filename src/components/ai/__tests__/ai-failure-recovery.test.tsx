import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AiFailureRecoveryAction, AiFailureRecoveryContext } from '../workspace/ai-failure-recovery';
import { initI18n, t } from '@/locales';
import { useAppStore } from '@/stores/appStore';

afterEach(cleanup);

describe('failed model recovery actions', () => {
  it.each(['zh-CN', 'en-US'] as const)('localizes recovery, blocks cooldown and keeps old turns inactive in %s', async locale => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const retried: string[] = [];
    const context = { recovery: { turnId: 'latest', kind: 'retry' as const }, busy: false, onRetry: (id: string) => retried.push(id) };
    const { rerender } = render(<AiFailureRecoveryContext.Provider value={context}>
      <AiFailureRecoveryAction turnId="old" /><AiFailureRecoveryAction turnId="latest" />
    </AiFailureRecoveryContext.Provider>);
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button').querySelector('svg')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }));
    expect(retried).toEqual(['latest']);
    rerender(<AiFailureRecoveryContext.Provider value={{ ...context, busy: true }}><AiFailureRecoveryAction turnId="latest" /></AiFailureRecoveryContext.Provider>);
    const busy = screen.getByRole('button', { name: t('ai.error.recovery.retrying') });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
    expect(busy.querySelector('svg')).toBeNull();
    fireEvent.click(busy);
    expect(retried).toHaveLength(1);
    rerender(<AiFailureRecoveryContext.Provider value={{ ...context, recovery: { ...context.recovery, retryAt: Date.now() + 60_000 } }}><AiFailureRecoveryAction turnId="latest" /></AiFailureRecoveryContext.Provider>);
    expect(screen.getByRole('button')).toBeDisabled();
    expect(screen.getByRole('button')).toHaveTextContent(locale === 'zh-CN' ? '秒后可重试' : 'Retry in');
    fireEvent.click(screen.getByRole('button'));
    expect(retried).toEqual(['latest']);
  });

  it('offers configuration recovery and tool verification without retrying', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    let opened = 0;
    const { rerender } = render(<AiFailureRecoveryContext.Provider value={{ recovery: { turnId: 'latest', kind: 'settings' }, busy: false, onSettings: () => { opened++; } }}><AiFailureRecoveryAction turnId="latest" /></AiFailureRecoveryContext.Provider>);
    expect(screen.getByRole('button').querySelector('svg')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check configuration' }));
    expect(opened).toBe(1);
    rerender(<AiFailureRecoveryContext.Provider value={{ recovery: { turnId: 'latest', kind: 'verify' }, busy: false }}><AiFailureRecoveryAction turnId="latest" /></AiFailureRecoveryContext.Provider>);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText(t('ai.error.recovery.verify'))).toBeVisible();
  });

  it('distinguishes offline vs unreachable provider and offers read-only inspection for uncertain effects', async () => {
    const originalOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
    const setOnLine = (value: boolean) => {
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value });
    };
    try {
      setOnLine(true);
      useAppStore.setState({ locale: 'zh-CN' });
      await initI18n('zh-CN');
      let openedSettings = 0;
      let inspected = 0;
      const { rerender } = render(
        <AiFailureRecoveryContext.Provider value={{
          recovery: { turnId: 'latest', kind: 'retry', networkFailure: true },
          busy: false,
          onRetry: () => {},
          onSettings: () => { openedSettings += 1; },
        }}>
          <AiFailureRecoveryAction turnId="latest" />
        </AiFailureRecoveryContext.Provider>,
      );
      const checkModel = screen.getByRole('button', { name: '检查模型/代理' });
      expect(checkModel).toHaveClass('text-xs');
      expect(checkModel).not.toHaveClass('text-[11px]');
      fireEvent.click(checkModel);
      expect(openedSettings).toBe(1);

      setOnLine(false);
      fireEvent(window, new Event('offline'));
      expect(screen.getByText('当前设备未连接网络，恢复联网后可重试。')).toBeVisible();
      expect(screen.getByRole('button', { name: t('common.retry') })).toBeEnabled();
      expect(screen.queryByRole('button', { name: '检查模型/代理' })).toBeNull();

      setOnLine(true);
      rerender(
        <AiFailureRecoveryContext.Provider value={{
          recovery: { turnId: 'latest', kind: 'verify', uncertainEffects: true },
          busy: false,
          inspectReadOnlyRemote: true,
          onInspectReadOnly: () => { inspected += 1; },
        }}>
          <AiFailureRecoveryAction turnId="latest" />
        </AiFailureRecoveryContext.Provider>,
      );
      const inspectButton = screen.getByRole('button', { name: '只读核查远端状态' });
      fireEvent.click(inspectButton);
      expect(inspected).toBe(1);

      rerender(
        <AiFailureRecoveryContext.Provider value={{
          recovery: { turnId: 'latest', kind: 'verify', uncertainEffects: true },
          busy: false,
          inspectReadOnlyRemote: false,
          onInspectReadOnly: () => { inspected += 1; },
        }}>
          <AiFailureRecoveryAction turnId="latest" />
        </AiFailureRecoveryContext.Provider>,
      );
      const inspectLocalButton = screen.getByRole('button', { name: '只读核查当前状态' });
      fireEvent.click(inspectLocalButton);
      expect(inspected).toBe(2);

      let continued = 0;
      rerender(
        <AiFailureRecoveryContext.Provider value={{
          recovery: { turnId: 'latest', kind: 'retry', hasPartialText: true },
          busy: false,
          onRetry: () => { continued += 1; },
        }}>
          <AiFailureRecoveryAction turnId="latest" />
        </AiFailureRecoveryContext.Provider>,
      );
      const continueBtn = screen.getByRole('button', { name: '从中断处继续' });
      fireEvent.click(continueBtn);
      expect(continued).toBe(1);
    } finally {
      if (originalOnLine) {
        Object.defineProperty(Navigator.prototype, 'onLine', originalOnLine);
      } else {
        delete (window.navigator as { onLine?: boolean }).onLine;
      }
    }
  });
});
