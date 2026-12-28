import { describe, expect, it } from 'vitest';
import {
  PredictiveLocalEchoEngine,
  type PredictiveEchoContext,
} from '../predictive-local-echo';

const baseContext: PredictiveEchoContext = {
  mode: 'always',
  isRemoteSsh: true,
  isAlternateScreen: false,
  isNativeInputOwned: false,
};

describe('PredictiveLocalEchoEngine', () => {
  it('predicts printable ASCII immediately and reconciles confirmed remote echo', () => {
    const engine = new PredictiveLocalEchoEngine();

    const predictedA = engine.onUserInput('l', baseContext, 100);
    const predictedB = engine.onUserInput('s', baseContext, 110);
    expect(predictedA).toBe('\x1b[2;4ml\x1b[22;24m');
    expect(predictedB).toBe('\x1b[2;4ms\x1b[22;24m');
    expect(engine.pendingCount).toBe(2);

    // First char 'l' returns from remote -> erases 2 predicted cells, writes 'l', redraws 's'
    const reconciled1 = engine.onRemoteOutput('l', baseContext, 200);
    expect(reconciled1).toBe('\b \b\b \bl\x1b[2;4ms\x1b[22;24m');
    expect(engine.pendingCount).toBe(1);

    // Second char 's' returns -> erases 1 predicted cell, writes 's' with no tail
    const reconciled2 = engine.onRemoteOutput('s', baseContext, 210);
    expect(reconciled2).toBe('\b \bs');
    expect(engine.pendingCount).toBe(0);
    expect(engine.rttMs).toBeGreaterThanOrEqual(90);
  });

  it('activates automatically in auto mode when RTT exceeds threshold and stays off on low RTT', () => {
    const engine = new PredictiveLocalEchoEngine();
    const autoCtx: PredictiveEchoContext = { ...baseContext, mode: 'auto' };

    // Fast 10ms RTT keeps auto mode inactive
    expect(engine.onUserInput('a', autoCtx, 100)).toBeNull();
    expect(engine.onRemoteOutput('a', autoCtx, 110)).toBe('a');
    expect(engine.isActiveInAutoMode).toBe(false);

    // High latency 150ms RTT activates auto mode
    engine.onUserInput('b', autoCtx, 200);
    engine.onRemoteOutput('b', autoCtx, 350);
    engine.onUserInput('c', autoCtx, 400);
    engine.onRemoteOutput('c', autoCtx, 550);
    expect(engine.isActiveInAutoMode).toBe(true);
    expect(engine.onUserInput('d', autoCtx, 600)).toBe('\x1b[2;4md\x1b[22;24m');
  });

  it('suppresses prediction on password prompts, alternate screen, NIP owned mode, and local terminals', () => {
    const engine = new PredictiveLocalEchoEngine();

    // Local terminal never predicts
    expect(engine.onUserInput('x', { ...baseContext, isRemoteSsh: false }, 100)).toBeNull();

    // Alternate screen (vim/htop) never predicts
    expect(engine.onUserInput('x', { ...baseContext, isAlternateScreen: true }, 100)).toBeNull();

    // NIP owned prompt never predicts
    expect(engine.onUserInput('x', { ...baseContext, isNativeInputOwned: true }, 100)).toBeNull();

    // Password prompt suppresses prediction until newline
    engine.onRemoteOutput('alice@prod password: ', baseContext, 200);
    expect(engine.onUserInput('s', baseContext, 210)).toBeNull();

    // After newline, prediction resumes
    engine.onRemoteOutput('\r\n$ ', baseContext, 300);
    expect(engine.onUserInput('l', baseContext, 310)).toBe('\x1b[2;4ml\x1b[22;24m');
  });

  it('erases stale unconfirmed predictions and suppresses until newline on silent ECHO=0 prompts', () => {
    const engine = new PredictiveLocalEchoEngine();
    expect(engine.onUserInput('p', baseContext, 100)).toBe('\x1b[2;4mp\x1b[22;24m');

    // No echo arrives after 1600ms -> erase and suppress
    expect(engine.flushStalePredictions(1_700)).toBe('\b \b');
    expect(engine.pendingCount).toBe(0);
    expect(engine.onUserInput('w', baseContext, 1_750)).toBeNull();

    // Enter resets suppression
    engine.onUserInput('\r', baseContext, 1_800);
    expect(engine.onUserInput('a', baseContext, 1_850)).toBe('\x1b[2;4ma\x1b[22;24m');
  });

  it('supports local backspace within pending predicted suffix', () => {
    const engine = new PredictiveLocalEchoEngine();
    engine.onUserInput('a', baseContext, 100);
    engine.onUserInput('b', baseContext, 110);
    expect(engine.onUserInput('\x7f', baseContext, 120)).toBe('\b \b');
    expect(engine.pendingCount).toBe(1);
  });
});
