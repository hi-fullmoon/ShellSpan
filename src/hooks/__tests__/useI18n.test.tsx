import React, { act, useEffect, useMemo } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useI18n } from '@/hooks/useI18n';
import { changeLocale } from '@/locales';
import { useAppStore } from '@/stores/appStore';

const MemoizedLabel: React.FC = () => {
  const { t } = useI18n();
  const label = useMemo(() => t('settings.shortcuts.openWorkbench'), [t]);

  return <span>{label}</span>;
};

interface LanguageFixtureProps {
  onRenderReady?: (ready: boolean) => void;
  onChildMount?: () => void;
  onChildUnmount?: () => void;
}

const MountTracker: React.FC<{ onMount?: () => void; onUnmount?: () => void }> = ({
  onMount,
  onUnmount,
}) => {
  useEffect(() => {
    onMount?.();
    return () => {
      onUnmount?.();
    };
  }, [onMount, onUnmount]);

  return null;
};

const LanguageFixture: React.FC<LanguageFixtureProps> = ({
  onRenderReady,
  onChildMount,
  onChildUnmount,
}) => {
  const { ready, locale, setLocale, t } = useI18n();
  onRenderReady?.(ready);

  if (!ready) return null;

  return (
    <>
      <MountTracker onMount={onChildMount} onUnmount={onChildUnmount} />
      <button type="button" onClick={() => setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN')}>
        {t('common.save')}
      </button>
      <span>{t('common.cancel')}</span>
      <MemoizedLabel />
    </>
  );
};

describe('useI18n', () => {
  beforeEach(async () => {
    await changeLocale('zh-CN');
    useAppStore.setState({ locale: 'zh-CN' });
  });

  it('updates direct and memoized translations immediately when the locale changes', async () => {
    render(<LanguageFixture />);

    expect(await screen.findByRole('button', { name: '保存' })).toBeInTheDocument();
    expect(screen.getByText('取消')).toBeInTheDocument();
    expect(screen.getByText('打开工作台')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
    });

    // Locale initialization is promise-based and can finish after React's event
    // act boundary under a saturated full-suite worker. Wait for the observable
    // language change with an explicit gate-sized timeout instead of assuming a
    // particular microtask schedule.
    expect(await screen.findByRole('button', { name: 'Save' }, { timeout: 5_000 }))
      .toBeInTheDocument();
    expect(screen.getByText('Cancel')).toBeInTheDocument();
    expect(screen.getByText('Open Workbench')).toBeInTheDocument();
  });

  it('keeps ready true and does not unmount children while switching locales', async () => {
    const readyStates: boolean[] = [];
    let mountCount = 0;
    let unmountCount = 0;
    const onChildMount = (): void => { mountCount += 1; };
    const onChildUnmount = (): void => { unmountCount += 1; };

    render(
      <LanguageFixture
        onRenderReady={(ready) => readyStates.push(ready)}
        onChildMount={onChildMount}
        onChildUnmount={onChildUnmount}
      />,
    );

    expect(await screen.findByRole('button', { name: '保存' })).toBeInTheDocument();
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
    });

    expect(await screen.findByRole('button', { name: 'Save' }, { timeout: 5_000 }))
      .toBeInTheDocument();
    expect(readyStates.length).toBeGreaterThan(0);
    expect(readyStates.every(Boolean)).toBe(true);
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    });

    expect(await screen.findByRole('button', { name: '保存' }, { timeout: 5_000 }))
      .toBeInTheDocument();
    expect(readyStates.every(Boolean)).toBe(true);
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
  });
});
