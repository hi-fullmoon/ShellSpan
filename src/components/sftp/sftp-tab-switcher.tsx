import { useEffect, useMemo, useRef, useState } from 'react';
import { FolderIcon, FolderSyncIcon, SearchIcon } from 'lucide-react';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { getShortcutKeys } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { useSftpStore } from '@/stores/sftpStore';

export function SftpTabSwitcher() {
  const { t } = useI18n();
  const platform = usePlatform();
  const connections = useSftpStore((state) => state.connections);
  const activeId = useSftpStore((state) => state.activeConnectionId);
  const binding = useAppStore((state) => state.shortcuts.switchSftpTab ?? DEFAULT_SHORTCUTS.switchSftpTab);
  const shortcutLabel = binding ? getShortcutKeys(binding, platform).join(' ') : '';
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return connections;
    return connections.filter((connection) => {
      const target = [
        connection.title,
        connection.connection?.host ?? '',
        connection.connection?.username ?? '',
      ].join(' ').toLocaleLowerCase();
      return target.includes(normalized);
    });
  }, [connections, query]);

  useEffect(() => {
    const show = () => {
      setQuery('');
      setOpen(true);
    };
    document.addEventListener('shellspan:switch-sftp-tab', show);
    return () => document.removeEventListener('shellspan:switch-sftp-tab', show);
  }, []);

  useEffect(() => {
    setIndex(Math.max(0, filtered.findIndex((connection) => connection.id === activeId)));
  }, [activeId, filtered, open]);

  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [index, open]);

  const select = (id: string) => {
    useSftpStore.getState().setActiveConnection(id);
    setOpen(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) setQuery('');
      }}
    >
      <DialogContent className="top-[12vh] flex h-[min(32rem,76vh)] max-h-[76vh] min-h-0 w-[calc(100%-2rem)] max-w-xl translate-y-0 flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 px-4 pb-3 pt-4 pr-12">
          <DialogTitle>{t('settings.shortcuts.switchSftpTab')}</DialogTitle>
          <DialogDescription>{t('sftp.tabSwitcher.description')}</DialogDescription>
        </DialogHeader>

        <div className="shrink-0 px-4 pb-4">
          <InputGroup className="h-10">
            <InputGroupInput
              autoFocus
              type="search"
              value={query}
              aria-label={t('sftp.tabSwitcher.search')}
              placeholder={t('sftp.tabSwitcher.search')}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                const key = event.key.toLocaleLowerCase();
                const isCtrlOnly = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
                const isNext = event.key === 'ArrowDown'
                  || (event.key === 'Tab' && !event.shiftKey)
                  || (isCtrlOnly && (key === 'n' || key === 'j'));
                const isPrevious = event.key === 'ArrowUp'
                  || (event.key === 'Tab' && event.shiftKey)
                  || (isCtrlOnly && (key === 'p' || key === 'k'));

                if (isNext) {
                  event.preventDefault();
                  if (filtered.length) setIndex((current) => (current + 1) % filtered.length);
                } else if (isPrevious) {
                  event.preventDefault();
                  if (filtered.length) setIndex((current) => (current - 1 + filtered.length) % filtered.length);
                } else if (event.key === 'Home') {
                  event.preventDefault();
                  setIndex(0);
                } else if (event.key === 'End') {
                  event.preventDefault();
                  setIndex(Math.max(0, filtered.length - 1));
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                  if (filtered[index]) select(filtered[index].id);
                }
              }}
            />
            <InputGroupAddon align="inline-start"><SearchIcon /></InputGroupAddon>
            {shortcutLabel && (
              <InputGroupAddon align="inline-end">
                <Kbd aria-label={t('sftp.tabSwitcher.shortcut')}>{shortcutLabel}</Kbd>
              </InputGroupAddon>
            )}
          </InputGroup>
        </div>

        <Separator className="data-horizontal:border-border/65" />

        <ScrollArea className="min-h-0 flex-1">
          {filtered.length === 0 ? (
            <div className="flex min-h-32 flex-col items-center justify-center gap-1 p-6 text-center">
              <p className="text-sm font-medium">{t('sftp.tabSwitcher.empty')}</p>
              <p className="text-xs text-muted-foreground">{t('sftp.tabSwitcher.emptyHint')}</p>
            </div>
          ) : (
            <div role="listbox" aria-label={t('settings.shortcuts.switchSftpTab')} className="flex flex-col gap-1 px-4 py-3">
              {filtered.map((connection, itemIndex) => {
                const selected = index === itemIndex;
                const current = connection.id === activeId;
                const Icon = connection.localOnly ? FolderIcon : FolderSyncIcon;
                const detail = connection.localOnly
                  ? t('commandPalette.detail.localFiles')
                  : connection.connection?.host
                    ? `${connection.connection.username}@${connection.connection.host}:${connection.connection.port}`
                    : '';
                return (
                  <Button
                    key={connection.id}
                    role="option"
                    ref={selected ? selectedRef : undefined}
                    aria-selected={selected}
                    variant="ghost"
                    className={cn(
                      'h-auto w-full items-start justify-start gap-1 rounded-lg px-3 py-2.5 text-left',
                      selected && 'bg-accent text-accent-foreground',
                    )}
                    onMouseEnter={() => setIndex(itemIndex)}
                    onFocus={() => setIndex(itemIndex)}
                    onClick={() => select(connection.id)}
                  >
                    <Icon data-icon="inline-start" className="mt-0.5" />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="truncate text-sm font-medium">{connection.title}</span>
                        {current && (
                          <Badge variant="secondary" size="sm" className={BADGE_TONES.sky}>
                            {t('sftp.tabSwitcher.current')}
                          </Badge>
                        )}
                      </span>
                      {detail && (
                        <span className="truncate text-xs font-normal text-muted-foreground">
                          {detail}
                        </span>
                      )}
                    </span>
                    <span className="flex h-5 w-5 shrink-0 items-center justify-end">
                      {selected && <Kbd aria-hidden="true">↵</Kbd>}
                    </span>
                  </Button>
                );
              })}
            </div>
          )}
        </ScrollArea>

        <DialogFooter className="shrink-0 flex-row flex-wrap items-center justify-between gap-2 px-4 py-3 pt-3">
          <span className="text-xs text-muted-foreground">
            {t('sftp.tabSwitcher.count', { count: filtered.length })}
          </span>
          <div className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
            <span className="flex items-center gap-1">
              <Kbd>↑</Kbd><Kbd>↓</Kbd>{t('sftp.tabSwitcher.navigate')}
            </span>
            <span className="flex items-center gap-1">
              <Kbd>↵</Kbd>{t('sftp.tabSwitcher.switch')}
            </span>
            <span className="flex items-center gap-1">
              <Kbd>Esc</Kbd>{t('sftp.tabSwitcher.close')}
            </span>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
