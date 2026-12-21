import React, { useEffect, useRef } from 'react';
import { ChevronRightIcon, SearchIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Kbd, KbdGroup } from '@/components/ui/kbd';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { getShortcutKeys, isLeaderShortcutAction } from '@/lib/shortcuts';
import {
  splitHighlightSegments,
  type SettingsSearchOutput,
  type SettingsSearchResult,
} from '@/lib/settings/settings-search';
import { cn } from '@/lib/utils';
import { DEFAULT_SHORTCUTS } from '@/stores/appStore';
import type { ShortcutAction, ShortcutBindings } from '@/types';
import { SettingsGroup } from './settings-layout';

interface SettingsSearchResultsProps {
  readonly search: SettingsSearchOutput;
  readonly activeIndex: number;
  readonly shortcuts: ShortcutBindings;
  readonly onActiveIndexChange: (index: number) => void;
  readonly onSelectResult: (result: SettingsSearchResult) => void;
  readonly onClearSearch: () => void;
}

const HighlightedText: React.FC<{ text: string; terms: readonly string[] }> = ({ text, terms }) => {
  const segments = splitHighlightSegments(text, terms);
  return (
    <>
      {segments.map((segment, index) => (
        segment.highlighted ? (
          <mark
            key={index}
            className="rounded-xs bg-primary/15 px-0.5 text-foreground"
          >
            {segment.text}
          </mark>
        ) : (
          <React.Fragment key={index}>{segment.text}</React.Fragment>
        )
      ))}
    </>
  );
};

const ResultShortcutBadge: React.FC<{
  action: ShortcutAction;
  shortcuts: ShortcutBindings;
}> = ({ action, shortcuts }) => {
  const platform = usePlatform();
  const { t } = useI18n();
  const binding = shortcuts[action] ?? DEFAULT_SHORTCUTS[action];
  const leaderBinding = shortcuts.terminalLeader ?? DEFAULT_SHORTCUTS.terminalLeader;

  const renderKeys = (shortcut: string) => {
    if (!shortcut) {
      return <span className="text-xs text-muted-foreground">{t('settings.shortcuts.unassigned')}</span>;
    }
    return (
      <KbdGroup>
        {getShortcutKeys(shortcut, platform).map((key, index) => (
          <Kbd key={`${key}-${index}`}>{key}</Kbd>
        ))}
      </KbdGroup>
    );
  };

  if (isLeaderShortcutAction(action)) {
    return (
      <span className="flex shrink-0 items-center gap-1.5">
        {renderKeys(leaderBinding)}
        <span aria-hidden="true" className="text-xs text-muted-foreground">→</span>
        {renderKeys(binding)}
      </span>
    );
  }
  return <span className="shrink-0">{renderKeys(binding)}</span>;
};

export const SettingsSearchResults: React.FC<SettingsSearchResultsProps> = ({
  search,
  activeIndex,
  shortcuts,
  onActiveIndexChange,
  onSelectResult,
  onClearSearch,
}) => {
  const { t } = useI18n();
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const activeResult = search.flatResults[activeIndex];

  useEffect(() => {
    if (!activeResult) return;
    const node = itemRefs.current.get(activeResult.id);
    node?.scrollIntoView?.({ block: 'nearest' });
  }, [activeResult]);

  if (search.totalCount === 0) {
    return (
      <div data-slot="settings-search-empty" className="px-3">
        <EmptyState
          icon={<SearchIcon className="size-5" aria-hidden="true" />}
          title={t('settings.search.emptyTitle')}
          description={t('settings.search.emptyDescription')}
          className="py-16"
          action={(
            <Button type="button" variant="soft" size="sm" onClick={onClearSearch}>
              {t('settings.search.clear')}
            </Button>
          )}
        />
      </div>
    );
  }

  const indexById = new Map(search.flatResults.map((item, index) => [item.id, index]));

  return (
    <div
      data-slot="settings-search-results"
      aria-label={t('settings.search.resultsRegion')}
      className="flex w-full flex-col gap-3 px-3"
    >
      {search.groups.map((group) => (
        <div
          key={group.section}
          data-search-section={group.section}
          className="flex min-w-0 flex-col"
        >
          <SettingsGroup
            title={group.sectionTitle}
            titleId={`settings-search-group-${group.section}`}
          >
            {group.items.map((item) => {
              const flatIndex = indexById.get(item.id) ?? 0;
              const isActive = flatIndex === activeIndex;
              return (
                <button
                  key={item.id}
                  id={`settings-search-option-${item.id}`}
                  ref={(element) => {
                    if (element) itemRefs.current.set(item.id, element);
                    else itemRefs.current.delete(item.id);
                  }}
                  type="button"
                  data-slot="settings-search-item"
                  data-search-result-id={item.id}
                  data-active={isActive ? 'true' : undefined}
                  aria-current={isActive ? 'true' : undefined}
                  onMouseEnter={() => onActiveIndexChange(flatIndex)}
                  onFocus={() => onActiveIndexChange(flatIndex)}
                  onClick={() => onSelectResult(item)}
                  className={cn(
                    'flex min-h-13 w-full items-center justify-between gap-4 px-4 py-2.5 text-left transition-colors outline-none',
                    'hover:bg-accent/55 focus-visible:bg-accent/65 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50',
                    isActive && 'bg-accent/60',
                  )}
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="min-w-0 text-sm font-medium text-foreground">
                        <HighlightedText text={item.title} terms={search.terms} />
                      </span>
                      {item.groupTitle && item.groupTitle !== item.title && (
                        <span className="min-w-0 truncate text-xs text-muted-foreground">
                          <HighlightedText text={item.groupTitle} terms={search.terms} />
                        </span>
                      )}
                    </div>
                    {item.description && (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        <HighlightedText text={item.description} terms={search.terms} />
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {item.shortcutAction && (
                      <ResultShortcutBadge action={item.shortcutAction} shortcuts={shortcuts} />
                    )}
                    <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/70" />
                  </div>
                </button>
              );
            })}
          </SettingsGroup>
        </div>
      ))}
    </div>
  );
};
