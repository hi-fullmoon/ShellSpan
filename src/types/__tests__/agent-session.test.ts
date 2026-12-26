import { describe, expect, it } from 'vitest';
import {
  normalizeKillProcessResultState,
  type KillProcessResultState,
} from '../agent-session';

describe('normalizeKillProcessResultState', () => {
  it('accepts all canonical lowerCamelCase states unchanged', () => {
    const canonical: KillProcessResultState[] = [
      'terminationRequested',
      'terminated',
      'unknown',
      'running',
      'exited',
      'cancelled',
      'timedOut',
      'failed',
    ];
    for (const state of canonical) {
      expect(normalizeKillProcessResultState(state)).toBe(state);
    }
  });

  it('returns undefined for unrecognized state values', () => {
    expect(normalizeKillProcessResultState('')).toBeUndefined();
    expect(normalizeKillProcessResultState('Running')).toBeUndefined();
    expect(normalizeKillProcessResultState('terminatedRequested')).toBeUndefined();
    expect(normalizeKillProcessResultState('EXITED')).toBeUndefined();
    expect(normalizeKillProcessResultState('toString')).toBeUndefined();
    expect(normalizeKillProcessResultState('constructor')).toBeUndefined();
    expect(normalizeKillProcessResultState('__proto__')).toBeUndefined();
    expect(normalizeKillProcessResultState('hasOwnProperty')).toBeUndefined();
  });
});
