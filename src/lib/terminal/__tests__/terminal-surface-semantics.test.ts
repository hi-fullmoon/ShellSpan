import { describe, expect, it } from 'vitest';

import {
  resolveTerminalSurfacePresentation,
  terminalConnectionPresentationState,
  terminalIntegrationUnavailableKind,
  windowsPowerShell7Unavailable,
} from '../terminal-surface-semantics';

describe('terminal surface semantics', () => {
  it.each([
    ['connecting', 'initializing'],
    ['connected', 'unavailable'],
    ['disconnected', 'unavailable'],
    ['error', 'unavailable'],
    [undefined, 'unavailable'],
  ] as const)('maps terminal status %s to %s', (status, expected) => {
    expect(terminalConnectionPresentationState(status)).toBe(expected);
  });

  it('does not claim visible-command support without an authoritative ready state', () => {
    const current = terminalConnectionPresentationState('connected');
    expect(current).not.toBe('ready');
    expect(resolveTerminalSurfacePresentation('boundTerminal', current)).toEqual({
      state: 'unavailable',
      realTerminalState: 'unavailable',
    });
  });

  it.each(['initializing', 'ready', 'busy', 'unavailable'] as const)(
    'keeps an ordinary Direct selection ordinary while real-terminal state is %s',
    (realTerminalState) => {
      expect(resolveTerminalSurfacePresentation('direct', realTerminalState)).toEqual({
        state: 'direct',
        realTerminalState,
      });
    },
  );

  it('requires an explicit future runtime signal to present Direct fallback', () => {
    expect(resolveTerminalSurfacePresentation(
      'direct',
      'unavailable',
      { kind: 'directFallback' },
    )).toEqual({
      state: 'directFallback',
      realTerminalState: 'unavailable',
    });
  });

  it('parses structured Windows PowerShell 7 unavailable reasons and ignores unrelated ones', () => {
    expect(windowsPowerShell7Unavailable('windowsPowerShell7Missing:7.4.0')).toEqual({
      kind: 'missing',
      minimum: '7.4.0',
    });
    expect(windowsPowerShell7Unavailable('windowsPowerShell7TooOld:7.3.11:7.4.0')).toEqual({
      kind: 'tooOld',
      actual: '7.3.11',
      minimum: '7.4.0',
    });
    expect(windowsPowerShell7Unavailable('windowsPowerShell7TooOld:7.5.0-preview.3:7.4.0')).toEqual({
      kind: 'tooOld',
      actual: '7.5.0-preview.3',
      minimum: '7.4.0',
    });
    expect(windowsPowerShell7Unavailable('windowsPowerShell7Untrusted')).toEqual({
      kind: 'untrusted',
    });
    expect(windowsPowerShell7Unavailable('nativeProfileMismatch')).toBeNull();
    expect(windowsPowerShell7Unavailable('remoteGlibcTooOld:2.27:2.28')).toBeNull();
    expect(windowsPowerShell7Unavailable(undefined)).toBeNull();
  });

  it('classifies integration unavailable reasons consistently', () => {
    expect(terminalIntegrationUnavailableKind('nativeUploadFailed')).toBe('uploadFailed');
    expect(terminalIntegrationUnavailableKind('nativeStartupTimedOut')).toBe('startupTimedOut');
    expect(terminalIntegrationUnavailableKind('nativeControlClosed')).toBe('controlClosed');
    expect(terminalIntegrationUnavailableKind('controlChannelClosed')).toBe('controlClosed');
    expect(terminalIntegrationUnavailableKind('unsupportedShell')).toBe('unsupportedShell');
    expect(terminalIntegrationUnavailableKind('unsupportedRemoteShell')).toBe('unsupportedShell');
    expect(terminalIntegrationUnavailableKind('nativeResourcesUnavailable')).toBe('resourcesUnavailable');
    expect(terminalIntegrationUnavailableKind('nativeCapabilityMissing')).toBe('capabilityUnavailable');
    expect(terminalIntegrationUnavailableKind('nativeProfileMismatch')).toBe('capabilityUnavailable');
    expect(terminalIntegrationUnavailableKind('remoteBoundTerminalDisabled')).toBeNull();
    expect(terminalIntegrationUnavailableKind(undefined)).toBeNull();
  });
});
