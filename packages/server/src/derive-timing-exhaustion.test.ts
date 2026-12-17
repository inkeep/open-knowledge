import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type BridgeRaceRig, createBridgeRaceRig } from './bridge-race-rig.test-helper.ts';
import type { LossCaptureEventInput } from './loss-capture.ts';
import { getMetrics } from './metrics.ts';

const GEN1 =
  '## Guide\n\nIntro paragraph.\n\n<Tabs>\n\n<Tab>\n\nStep one bod\n\n</Tab>\n\n</Tabs>\n';
const PENDING_LINE = 'Step one body.';
const STALE_LINE = 'Step one bod';

const MAX_DRAINS = 30;

function stageUnpropagatedKeystroke(rig: BridgeRaceRig): void {
  rig.editFragment(GEN1);
  rig.settle(1);
  rig.externalYtextEdit('poke', (yt) => yt.insert(yt.length, '\nTrailing.\n'));
  rig.echoFragmentEdit(rig.ytext.toString(), STALE_LINE, PENDING_LINE, {
    advanceFreshness: false,
  });
}

function sourceWrite(rig: BridgeRaceRig, text: string): void {
  rig.externalYtextEdit('source-write', (yt) => yt.insert(yt.length, `\n${text}\n`), {
    advanceFreshness: false,
  });
}

describe('derive-timing defer exhaustion (H2 exhaustion arm)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('sustained deferral preserves the keystroke until the guard force-resolves loudly', () => {
    const recorded: LossCaptureEventInput[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'exhaustion-bound.md',
      setupOverrides: {
        lossRing: {
          record: async (input) => {
            recorded.push(input);
          },
        },
      },
    });
    const before = getMetrics().deriveTimingDeferForceResolved;
    try {
      stageUnpropagatedKeystroke(rig);

      let forced = false;
      for (let i = 0; i < MAX_DRAINS && !forced; i++) {
        expect(rig.serializeFragment()).toContain(PENDING_LINE);
        sourceWrite(rig, `trailing-${i}`);
        forced = getMetrics().deriveTimingDeferForceResolved > before;
      }

      expect(forced).toBe(true);
      expect(rig.serializeFragment()).not.toContain(PENDING_LINE);
      expect(getMetrics().deriveTimingDeferForceResolved).toBe(before + 1);

      const evt = recorded.find(
        (e) => e.event === 'checkpoint-write' && e.site === 'derive-timing-exhaustion',
      );
      expect(evt).toBeDefined();
      expect(evt?.direction).toBe('b');
      expect(typeof evt?.lostLen).toBe('number');
      expect(JSON.stringify(evt)).not.toContain(PENDING_LINE);
    } finally {
      rig.cleanup();
    }
  });

  test('a deferring doc reaches the bound through pure drains under a frozen clock', () => {
    const rig = createBridgeRaceRig({ documentPath: 'exhaustion-quiescent.md' });
    const before = getMetrics().deriveTimingDeferForceResolved;
    try {
      stageUnpropagatedKeystroke(rig);
      sourceWrite(rig, 'kick');
      expect(rig.serializeFragment()).toContain(PENDING_LINE);

      let forced = false;
      for (let i = 0; i < MAX_DRAINS && !forced; i++) {
        rig.forceARound({ advanceFreshness: false });
        forced = getMetrics().deriveTimingDeferForceResolved > before;
      }

      expect(forced).toBe(true);
      expect(rig.serializeFragment()).not.toContain(PENDING_LINE);
      expect(getMetrics().deriveTimingDeferForceResolved).toBe(before + 1);
    } finally {
      rig.cleanup();
    }
  });

  test('with the guard off nothing defers, so the exhaustion path never fires', () => {
    const rig = createBridgeRaceRig({
      documentPath: 'exhaustion-guard-off.md',
      setupOverrides: { deferGuardEnabled: false },
    });
    const before = getMetrics().deriveTimingDeferForceResolved;
    try {
      stageUnpropagatedKeystroke(rig);
      for (let i = 0; i < MAX_DRAINS; i++) sourceWrite(rig, `x-${i}`);
      expect(rig.serializeFragment()).not.toContain(PENDING_LINE);
      expect(getMetrics().deriveTimingDeferForceResolved).toBe(before);
    } finally {
      rig.cleanup();
    }
  });
});
