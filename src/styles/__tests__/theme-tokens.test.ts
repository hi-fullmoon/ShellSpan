import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('base theme palette and focus ring tokens', () => {
  const baseCss = readFileSync('src/styles/base.css', 'utf8');
  const tokensCss = readFileSync('src/styles/tokens.css', 'utf8');
  const focusCss = readFileSync('src/styles/focus.css', 'utf8');
  const stylesheet = new CSSStyleSheet();
  stylesheet.replaceSync(tokensCss);

  const normalizeColor = (value: string) => {
    const probe = document.createElement('span');
    probe.style.color = value;
    return probe.style.color;
  };

  const findRule = (selector: string) =>
    [...stylesheet.cssRules].find(
      (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.selectorText === selector,
    );

  it('defines the cool macOS-inspired light surface palette and blue focus ring tokens', () => {
    const lightRule = findRule(':root');
    expect(lightRule).toBeDefined();

    expect(lightRule?.style.getPropertyValue('--app-bg').trim()).toBe('#f5f6f8');
    expect(lightRule?.style.getPropertyValue('--app-surface').trim()).toBe('#ffffff');
    expect(lightRule?.style.getPropertyValue('--app-surface-muted').trim()).toBe('#f1f3f5');
    expect(lightRule?.style.getPropertyValue('--app-text').trim()).toBe('#14171c');
    expect(lightRule?.style.getPropertyValue('--app-text-soft').trim()).toBe('#5c6470');
    expect(normalizeColor(lightRule?.style.getPropertyValue('--app-border').trim() ?? '')).toBe(
      normalizeColor('rgba(15, 23, 42, 0.13)'),
    );
    expect(normalizeColor(lightRule?.style.getPropertyValue('--input').trim() ?? '')).toBe(
      normalizeColor('rgba(15, 23, 42, 0.16)'),
    );
    expect(lightRule?.style.getPropertyValue('--ring').trim()).toBe('#2563eb');
    expect(normalizeColor(lightRule?.style.getPropertyValue('--ring-halo').trim() ?? '')).toBe(
      normalizeColor('rgba(37, 99, 235, 0.18)'),
    );
    expect(lightRule?.style.getPropertyValue('--sidebar-ring').trim()).toBe('var(--ring)');
  });

  it('pairs the dark theme with matching macOS blue focus ring tokens', () => {
    const darkRule = findRule("[data-theme='dark']") ?? findRule('[data-theme="dark"]');
    expect(darkRule).toBeDefined();

    expect(darkRule?.style.getPropertyValue('--ring').trim()).toBe('#60a5fa');
    expect(normalizeColor(darkRule?.style.getPropertyValue('--ring-halo').trim() ?? '')).toBe(
      normalizeColor('rgba(96, 165, 250, 0.24)'),
    );
    expect(darkRule?.style.getPropertyValue('--sidebar-ring').trim()).toBe('var(--ring)');
    expect(darkRule?.style.getPropertyValue('--app-button').trim()).toBe('#3f4145');
    expect(darkRule?.style.getPropertyValue('--destructive-solid').trim()).toBe('#dc2626');
    expect(darkRule?.style.getPropertyValue('--destructive-foreground').trim()).toBe('#ffffff');
    expect(focusCss).toContain("[data-slot='agent-workspace-divider']:focus-visible");
  });

  it('applies the blue border and soft halo to bordered form controls while preserving invalid and borderless opt-outs', () => {
    expect(focusCss).toContain("[data-slot='input']:not([aria-invalid='true'], .border-0):focus-visible");
    expect(focusCss).toContain("[data-slot='textarea']:not([aria-invalid='true'], .border-0):focus-visible");
    expect(focusCss).toContain("[data-slot='select-trigger']:not([aria-invalid='true'], [data-variant='ghost']):focus-visible");
    expect(focusCss).toContain("[data-slot='input-group']:not(:has([aria-invalid='true'])):has([data-slot='input-group-control']:focus-visible)");
    expect(focusCss).toContain('border-color: var(--ring);');
    expect(focusCss).toContain('box-shadow: 0 0 0 3px var(--ring-halo);');
  });

  it('insets the shared focus-visible outline by its full width so all four edges render evenly', () => {
    expect(focusCss).toMatch(/outline:\s*1\.5px solid var\(--ring\);\s*outline-offset:\s*-1\.5px;/);
  });

  it('suppresses focus-visible outlines on shared popups and highlight-driven rows so programmatic focus does not flash a ring', () => {
    for (const slot of [
      'dropdown-menu-content',
      'dropdown-menu-sub-content',
      'context-menu-content',
      'select-content',
      'combobox-content',
      'popover-content',
      'dialog-content',
      'alert-dialog-content',
      'drawer-content',
      'dropdown-menu-item',
      'dropdown-menu-sub-trigger',
      'dropdown-menu-checkbox-item',
      'dropdown-menu-radio-item',
      'select-item',
      'combobox-item',
    ]) {
      expect(focusCss).toContain(`[data-slot='${slot}']`);
    }
  });

  it('defines unified normal, hover, and active scrollbar color tokens and transitions', () => {
    const globalCss = readFileSync('src/styles/global.css', 'utf8');
    const terminalCss = readFileSync('src/styles/terminal.css', 'utf8');
    const aiResponsiveCss = readFileSync('src/components/ai/styles/responsive.css', 'utf8');
    const lightRule = findRule(':root');

    const normalizeMix = (value: string | undefined) => (value ?? '').trim().replace(/\s*,\s*/g, ', ');

    expect(normalizeMix(lightRule?.style.getPropertyValue('--app-scrollbar-thumb'))).toBe(
      'color-mix(in srgb, var(--app-text-soft) 32%, transparent)',
    );
    expect(normalizeMix(lightRule?.style.getPropertyValue('--app-scrollbar-thumb-hover'))).toBe(
      'color-mix(in srgb, var(--app-text-soft) 52%, transparent)',
    );
    expect(normalizeMix(lightRule?.style.getPropertyValue('--app-scrollbar-thumb-active'))).toBe(
      'color-mix(in srgb, var(--app-text-soft) 68%, transparent)',
    );
    expect(tokensCss).toContain('--color-app-scrollbar-thumb: var(--app-scrollbar-thumb);');
    expect(tokensCss).toContain('--color-app-scrollbar-thumb-hover: var(--app-scrollbar-thumb-hover);');
    expect(tokensCss).toContain('--color-app-scrollbar-thumb-active: var(--app-scrollbar-thumb-active);');

    expect(globalCss).toContain('::-webkit-scrollbar-thumb:active');
    expect(globalCss).toContain('background: var(--app-scrollbar-thumb-active);');
    expect(globalCss).toContain('transition: --app-native-scrollbar-thumb 300ms ease-out 350ms;');
    expect(globalCss).toContain(
      ":where([data-slot='select-content'], [data-slot='dropdown-menu-content'], [data-slot='dropdown-menu-sub-content']):where(:not([data-closed]))",
    );
    expect(globalCss).toContain(
      ':where(.native-scrollbar-default, .overflow-auto, .overflow-y-auto, .overflow-x-auto, .overflow-scroll, .overflow-y-scroll, .overflow-x-scroll, .ai-workspace-body, .ai-completion-popup):where(:not([data-closed]))',
    );
    expect(aiResponsiveCss).toContain('::-webkit-scrollbar-thumb:active');
    expect(aiResponsiveCss).toContain('background: var(--app-scrollbar-thumb-active);');
    expect(terminalCss).toContain('transition: opacity 200ms ease-out 0ms;');
    expect(terminalCss).toContain('transition: opacity 300ms ease-out 350ms;');
    expect(terminalCss).toContain('transition: background-color 150ms ease-out;');
  });

  it('imports every style module from base.css with core layers before feature overrides', () => {
    const imported = [...baseCss.matchAll(/@import\s+['"]\.\/([^'"]+\.css)['"];/g)].map(([, file]) => file);
    const siblings = readdirSync('src/styles')
      .filter((entry) => entry.endsWith('.css') && entry !== 'base.css')
      .sort();

    expect([...imported].sort()).toEqual(siblings);
    expect(imported.slice(0, 3)).toEqual(['tokens.css', 'global.css', 'focus.css']);
  });
});
