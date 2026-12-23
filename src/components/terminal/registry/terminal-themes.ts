import type { Terminal } from '@xterm/xterm';
import type { TerminalColorScheme } from '@/types';
import {
  applyTerminalColorOverrides,
  LIGHT_TERMINAL_ANSI_COLORS,
  type TerminalColorOverrides,
} from '@/lib/terminal/terminal-colors';

export type TerminalTheme = NonNullable<ConstructorParameters<typeof Terminal>[0]>['theme'];

const BELL_COOLDOWN_MS = 100;
let sharedBellContext: AudioContext | null = null;
let lastBellPlayedAt = 0;

export function playBellSound(): void {
  const AudioContextConstructor = window.AudioContext;
  if (!AudioContextConstructor) return;
  const now = performance.now();
  if (now - lastBellPlayedAt < BELL_COOLDOWN_MS) return;
  lastBellPlayedAt = now;
  if (!sharedBellContext || sharedBellContext.state === 'closed') {
    sharedBellContext = new AudioContextConstructor();
  }
  const context = sharedBellContext;
  if (context.state === 'suspended') {
    void context.resume().catch(() => {});
  }
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.frequency.value = 880;
  gain.gain.setValueAtTime(0.05, context.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.08);
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start();
  oscillator.stop(context.currentTime + 0.08);
}

const LIGHT_SELECTION_BACKGROUND = 'rgba(24, 24, 24, 0.22)';
const LIGHT_SELECTION_INACTIVE_BACKGROUND = 'rgba(24, 24, 24, 0.12)';

const TERMINAL_COLOR_THEMES: Record<Exclude<TerminalColorScheme, 'app'>, TerminalTheme> = {
  oneDark: {
    background: '#282c34',
    foreground: '#abb2bf',
    cursor: '#528bff',
    cursorAccent: '#21252b',
    black: '#282c34',
    red: '#e06c75',
    green: '#98c379',
    yellow: '#e5c07b',
    blue: '#61afef',
    magenta: '#c678dd',
    cyan: '#56b6c2',
    white: '#abb2bf',
  },
  solarizedDark: {
    background: '#002b36',
    foreground: '#839496',
    cursor: '#93a1a1',
    cursorAccent: '#002b36',
    black: '#073642',
    red: '#dc322f',
    green: '#859900',
    yellow: '#b58900',
    blue: '#268bd2',
    magenta: '#d33682',
    cyan: '#2aa198',
    white: '#eee8d5',
  },
  dracula: {
    background: '#282a36',
    foreground: '#e5e5df',
    cursor: '#e5e5df',
    cursorAccent: '#282a36',
    selectionBackground: '#44475a',
    black: '#21222c',
    red: '#ff5555',
    green: '#50fa7b',
    yellow: '#f1fa8c',
    blue: '#bd93f9',
    magenta: '#ff79c6',
    cyan: '#8be9fd',
    white: '#f8f8f2',
    brightBlack: '#6272a4',
    brightRed: '#ff6e6e',
    brightGreen: '#69ff94',
    brightYellow: '#ffffa5',
    brightBlue: '#d6acff',
    brightMagenta: '#ff92df',
    brightCyan: '#a4ffff',
    brightWhite: '#ffffff',
  },
  nord: {
    background: '#2e3440',
    foreground: '#d8dee9',
    cursor: '#d8dee9',
    cursorAccent: '#2e3440',
    selectionBackground: '#434c5e',
    black: '#3b4252',
    red: '#bf616a',
    green: '#a3be8c',
    yellow: '#ebcb8b',
    blue: '#81a1c1',
    magenta: '#b48ead',
    cyan: '#88c0d0',
    white: '#e5e9f0',
    brightBlack: '#4c566a',
    brightRed: '#bf616a',
    brightGreen: '#a3be8c',
    brightYellow: '#ebcb8b',
    brightBlue: '#81a1c1',
    brightMagenta: '#b48ead',
    brightCyan: '#8fbcbb',
    brightWhite: '#eceff4',
  },
  gruvboxDark: {
    background: '#282828',
    foreground: '#ebdbb2',
    cursor: '#ebdbb2',
    cursorAccent: '#282828',
    selectionBackground: '#504945',
    black: '#282828',
    red: '#cc241d',
    green: '#98971a',
    yellow: '#d79921',
    blue: '#458588',
    magenta: '#b16286',
    cyan: '#689d6a',
    white: '#a89984',
    brightBlack: '#928374',
    brightRed: '#fb4934',
    brightGreen: '#b8bb26',
    brightYellow: '#fabd2f',
    brightBlue: '#83a598',
    brightMagenta: '#d3869b',
    brightCyan: '#8ec07c',
    brightWhite: '#ebdbb2',
  },
  tokyoNight: {
    background: '#1a1b26',
    foreground: '#c0caf5',
    cursor: '#c0caf5',
    cursorAccent: '#1a1b26',
    selectionBackground: '#33467c',
    black: '#15161e',
    red: '#f7768e',
    green: '#9ece6a',
    yellow: '#e0af68',
    blue: '#7aa2f7',
    magenta: '#bb9af7',
    cyan: '#7dcfff',
    white: '#a9b1d6',
    brightBlack: '#414868',
    brightRed: '#f7768e',
    brightGreen: '#9ece6a',
    brightYellow: '#e0af68',
    brightBlue: '#7aa2f7',
    brightMagenta: '#bb9af7',
    brightCyan: '#7dcfff',
    brightWhite: '#c0caf5',
  },
  catppuccinMocha: {
    background: '#1e1e2e',
    foreground: '#cdd6f4',
    cursor: '#f5e0dc',
    cursorAccent: '#1e1e2e',
    selectionBackground: '#45475a',
    black: '#45475a',
    red: '#f38ba8',
    green: '#a6e3a1',
    yellow: '#f9e2af',
    blue: '#89b4fa',
    magenta: '#f5c2e7',
    cyan: '#94e2d5',
    white: '#bac2de',
    brightBlack: '#585b70',
    brightRed: '#f38ba8',
    brightGreen: '#a6e3a1',
    brightYellow: '#f9e2af',
    brightBlue: '#89b4fa',
    brightMagenta: '#f5c2e7',
    brightCyan: '#94e2d5',
    brightWhite: '#a6adc8',
  },
  light: {
    background: '#ffffff',
    foreground: '#1f2328',
    cursor: '#0969da',
    cursorAccent: '#ffffff',
    selectionBackground: LIGHT_SELECTION_BACKGROUND,
    selectionInactiveBackground: LIGHT_SELECTION_INACTIVE_BACKGROUND,
    ...LIGHT_TERMINAL_ANSI_COLORS,
  },
};

function isDarkAppTheme(): boolean {
  return document.documentElement.dataset.theme === 'dark';
}

function readAppColor(variable: string, lightFallback: string, darkFallback: string): string {
  const resolved = getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
  if (resolved) return resolved;
  return isDarkAppTheme() ? darkFallback : lightFallback;
}

const LIGHT_APP_TEXT_SOFT = '#5c6470';
const DARK_APP_TEXT_SOFT = '#a1a1aa';
const SCROLLBAR_SLIDER_ALPHA = {
  normal: 0.32,
  hover: 0.52,
  active: 0.68,
} as const;

function colorWithAlpha(color: string, alpha: number): string {
  const trimmed = color.trim();
  const hexMatch = /^#([\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1];
    const [r, g, b] = hex.length === 3
      ? [
          parseInt(hex[0] + hex[0], 16),
          parseInt(hex[1] + hex[1], 16),
          parseInt(hex[2] + hex[2], 16),
        ]
      : [
          parseInt(hex.slice(0, 2), 16),
          parseInt(hex.slice(2, 4), 16),
          parseInt(hex.slice(4, 6), 16),
        ];
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/i.exec(trimmed);
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
  }
  return `rgba(161, 161, 170, ${alpha})`;
}

function resolveScrollbarSliderColors(baseColor: string): Pick<
  NonNullable<TerminalTheme>,
  'scrollbarSliderBackground' | 'scrollbarSliderHoverBackground' | 'scrollbarSliderActiveBackground'
> {
  return {
    scrollbarSliderBackground: colorWithAlpha(baseColor, SCROLLBAR_SLIDER_ALPHA.normal),
    scrollbarSliderHoverBackground: colorWithAlpha(baseColor, SCROLLBAR_SLIDER_ALPHA.hover),
    scrollbarSliderActiveBackground: colorWithAlpha(baseColor, SCROLLBAR_SLIDER_ALPHA.active),
  };
}

function resolveBaseTerminalTheme(colorScheme: TerminalColorScheme): TerminalTheme {
  if (colorScheme !== 'app') {
    const preset = TERMINAL_COLOR_THEMES[colorScheme];
    const sliderBase = colorScheme === 'light'
      ? LIGHT_APP_TEXT_SOFT
      : (preset?.foreground ?? DARK_APP_TEXT_SOFT);
    return {
      ...preset,
      overviewRulerBorder: '#00000000',
      ...resolveScrollbarSliderColors(sliderBase),
    };
  }
  const ansiPalette = isDarkAppTheme() ? undefined : LIGHT_TERMINAL_ANSI_COLORS;
  const appTextSoft = readAppColor('--app-text-soft', LIGHT_APP_TEXT_SOFT, DARK_APP_TEXT_SOFT);
  return {
    // Keep search markers without xterm's default full-height ruler border.
    overviewRulerBorder: '#00000000',
    ...ansiPalette,
    background: readAppColor('--app-surface', '#ffffff', '#202122'),
    foreground: readAppColor('--app-text', '#14171c', '#d4d4d8'),
    cursor: readAppColor('--app-primary', '#18181b', '#b3b3b8'),
    cursorAccent: readAppColor('--app-primary-text', '#ffffff', '#191a1b'),
    ...resolveScrollbarSliderColors(appTextSoft),
    selectionBackground: readAppColor(
      '--app-terminal-selection',
      LIGHT_SELECTION_BACKGROUND,
      'rgba(244, 244, 245, 0.22)',
    ),
    selectionInactiveBackground: readAppColor(
      '--app-terminal-selection-inactive',
      LIGHT_SELECTION_INACTIVE_BACKGROUND,
      'rgba(244, 244, 245, 0.12)',
    ),
  };
}

export function resolveTerminalTheme(colorScheme: TerminalColorScheme, overrides: TerminalColorOverrides = {}): TerminalTheme {
  return applyTerminalColorOverrides(resolveBaseTerminalTheme(colorScheme) ?? {}, overrides);
}
