import { describe, expect, it } from 'vitest';
import { initI18n, preloadAllLocales, t } from '@/locales';
import { DEFAULT_SHORTCUTS } from '@/stores/appStore';
import {
  SETTINGS_SEARCH_ENTRIES,
  searchSettings,
  splitHighlightSegments,
} from '../settings-search';

describe('settings-search', () => {
  it('assigns unique target IDs to every indexed setting entry', () => {
    const ids = SETTINGS_SEARCH_ENTRIES.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('returns empty output when query is blank', async () => {
    await initI18n('en-US');
    const output = searchSettings('   ', {
      t,
      platform: 'macos',
      shortcuts: DEFAULT_SHORTCUTS,
    });
    expect(output.totalCount).toBe(0);
    expect(output.groups).toEqual([]);
    expect(output.flatResults).toEqual([]);
    expect(Object.values(output.countsBySection).every((count) => count === 0)).toBe(true);
  });

  it('supports bilingual search across Chinese and English queries after preloading locales', async () => {
    await initI18n('zh-CN');
    await preloadAllLocales();

    const byEnglish = searchSettings('font size', {
      t,
      platform: 'macos',
      shortcuts: DEFAULT_SHORTCUTS,
    });
    expect(byEnglish.flatResults[0]?.id).toBe('terminal-font-size');
    expect(byEnglish.groups[0]?.section).toBe('terminal');

    await initI18n('en-US');
    const byChinese = searchSettings('代理', {
      t,
      platform: 'macos',
      shortcuts: DEFAULT_SHORTCUTS,
    });
    expect(byChinese.flatResults.some((item) => item.id === 'network-environment-proxy')).toBe(true);
  });

  it('matches aliases, multi-term queries, and shortcut keybindings', async () => {
    await initI18n('en-US');
    await preloadAllLocales();

    const osc = searchSettings('osc52', {
      t,
      platform: 'macos',
      shortcuts: DEFAULT_SHORTCUTS,
    });
    expect(osc.flatResults[0]?.id).toBe('terminal-osc52');

    const multiTerm = searchSettings('terminal paste', {
      t,
      platform: 'macos',
      shortcuts: DEFAULT_SHORTCUTS,
    });
    expect(multiTerm.flatResults.map((item) => item.id)).toEqual(
      expect.arrayContaining(['terminal-multi-line-paste-warning', 'terminal-large-paste-warning']),
    );
    expect(multiTerm.flatResults.every((item) => item.section === 'terminal')).toBe(true);

    const byKeybinding = searchSettings('cmd+k', {
      t,
      platform: 'macos',
      shortcuts: { ...DEFAULT_SHORTCUTS, openCommandPalette: 'mod+k' },
    });
    expect(byKeybinding.flatResults.some((item) => item.id === 'shortcut-openCommandPalette')).toBe(true);
  });

  it('filters platform-specific and native-only settings accurately', async () => {
    await initI18n('en-US');

    const macResults = searchSettings('option', {
      t,
      platform: 'macos',
      shortcuts: DEFAULT_SHORTCUTS,
    });
    expect(macResults.flatResults.some((item) => item.id === 'terminal-mac-option-is-meta')).toBe(true);

    const windowsResults = searchSettings('option', {
      t,
      platform: 'windows',
      shortcuts: DEFAULT_SHORTCUTS,
    });
    expect(windowsResults.flatResults.some((item) => item.id === 'terminal-mac-option-is-meta')).toBe(false);

    const webResults = searchSettings('sandbox', {
      t,
      platform: 'macos',
      shortcuts: DEFAULT_SHORTCUTS,
      nativeRuntime: false,
    });
    expect(webResults.flatResults.some((item) => item.id === 'ai-agent-sandbox')).toBe(false);

    const nativeResults = searchSettings('sandbox', {
      t,
      platform: 'macos',
      shortcuts: DEFAULT_SHORTCUTS,
      nativeRuntime: true,
    });
    expect(nativeResults.flatResults.some((item) => item.id === 'ai-agent-sandbox')).toBe(true);
  });

  it('splits highlight segments safely with overlapping and special-character terms', () => {
    expect(splitHighlightSegments('OSC 52 clipboard', ['osc', '52'])).toEqual([
      { text: 'OSC', highlighted: true },
      { text: ' ', highlighted: false },
      { text: '52', highlighted: true },
      { text: ' clipboard', highlighted: false },
    ]);

    expect(splitHighlightSegments('Font size (px)', ['(px)', 'font', 'ont'])).toEqual([
      { text: 'Font', highlighted: true },
      { text: ' size ', highlighted: false },
      { text: '(px)', highlighted: true },
    ]);
  });
});
