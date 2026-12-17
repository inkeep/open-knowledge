import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createBridgeRaceRig } from './bridge-race-rig.test-helper.ts';
import { LOSS_EVENT_BACKSTOP_TRIP, type LossCaptureEventInput } from './loss-capture.ts';
import { getMetrics } from './metrics.ts';

const CYCLE_FORM_A = '# Cycle\n\nalpha side of the loop   \n';
const CYCLE_FORM_B = '# Cycle\n\nbravo side of the loop   \n';
function cycleForm(i: number): string {
  return i % 2 === 0 ? CYCLE_FORM_A : CYCLE_FORM_B;
}

function driveCycleUntilTrip(rig: ReturnType<typeof createBridgeRaceRig>, trips: number[]): void {
  for (let i = 0; i < 24 && trips.length === 0; i++) rig.seedSource(cycleForm(i));
}

describe('re-derive fixed-point backstop (H4)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('a normalize-equal-but-byte-different loop is not treated as converged and trips the backstop loudly', () => {
    const trips: number[] = [];
    const recorded: LossCaptureEventInput[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'backstop-trip.md',
      setupOverrides: {
        onReDeriveBackstop: (rounds) => trips.push(rounds),
        lossRing: {
          record: async (input) => {
            recorded.push(input);
          },
        },
      },
    });
    const before = getMetrics().reDeriveBackstopTripped;
    try {
      driveCycleUntilTrip(rig, trips);

      expect(trips.length).toBe(1);
      const rounds = trips[0] ?? 0;
      expect(rounds).toBeGreaterThanOrEqual(4);
      expect(getMetrics().reDeriveBackstopTripped).toBe(before + 1);

      const evt = recorded.find((e) => e.event === LOSS_EVENT_BACKSTOP_TRIP);
      expect(evt).toBeDefined();
      expect(evt?.direction).toBe('b');
      expect(evt?.site).toBe('rederive-backstop');
      expect(evt?.lostLen).toBeUndefined();
      expect(JSON.stringify(evt)).not.toContain('side of the loop');
    } finally {
      rig.cleanup();
    }
  });

  test('a churned-table respell oscillation trips: alternating pipe-dash table forms revisit without converging', () => {
    const trips: number[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'table-cycle.md',
      setupOverrides: { onReDeriveBackstop: (r) => trips.push(r) },
    });
    try {
      const tableA = '| a | alpha |\n| - | - |\n| 1 | 2 |   \n';
      const tableB = '| a | bravo |\n| - | - |\n| 1 | 2 |   \n';
      for (let i = 0; i < 24 && trips.length === 0; i++) {
        rig.seedSource(i % 2 === 0 ? tableA : tableB);
      }
      expect(trips.length).toBe(1);
    } finally {
      rig.cleanup();
    }
  });

  test('forward progress never trips: a monotonic non-round-trip edit stream advances without oscillating', () => {
    const trips: number[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'progress.md',
      setupOverrides: { onReDeriveBackstop: (r) => trips.push(r) },
    });
    try {
      for (let i = 0; i < 40; i++) rig.seedSource(`# Doc\n\nrunning body line ${i}   \n`);
      expect(trips).toEqual([]);
    } finally {
      rig.cleanup();
    }
  });

  test('legitimate flows never trip: WYSIWYG typing, round-trip source typing, and a churned-table respell all settle', () => {
    const trips: number[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'legit.md',
      setupOverrides: { onReDeriveBackstop: (r) => trips.push(r) },
    });
    try {
      for (let i = 0; i < 20; i++) rig.editFragment(`# Doc\n\nbody line ${i}\n`);
      for (let i = 0; i < 20; i++) rig.seedSource(`# Doc\n\nsource line ${i}\n`);
      for (let i = 0; i < 20; i++) rig.churnedFragmentEdit(`| a | b${i} |\n|---|---|\n| 1 | 2 |\n`);

      expect(trips).toEqual([]);
    } finally {
      rig.cleanup();
    }
  });

  test("the spike's masking-class fixtures each settle to a fixed point without tripping", () => {
    const maskingFixtures = [
      '# Escape\n\n_leading underscore word\n\n[bracket opener text\n',
      'Wrap **before ** mid ** after** end.\n',
      '- top\n    - nested four\n        - deeper eight\n',
      '# Title   \n\nParagraph one ends here.   \n\nLast.\n',
      '1. one\n1. two\n1. three\n',
    ];
    for (const fixture of maskingFixtures) {
      const trips: number[] = [];
      const rig = createBridgeRaceRig({
        documentPath: 'masking.md',
        setupOverrides: { onReDeriveBackstop: (r) => trips.push(r) },
      });
      try {
        for (let i = 0; i < 20; i++) rig.churnedFragmentEdit(fixture);
        rig.settle(4);
        expect(trips).toEqual([]);
      } finally {
        rig.cleanup();
      }
    }
  });

  test('forced settlement rounds on a converged doc are fixed points, not events', () => {
    const trips: number[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'rest.md',
      setupOverrides: { onReDeriveBackstop: (r) => trips.push(r) },
    });
    try {
      rig.seedSource('# Rest\n\nsettled body.\n');
      rig.settle(20);
      expect(trips).toEqual([]);
    } finally {
      rig.cleanup();
    }
  });

  test('D2-deferred drains are non-events for the backstop', () => {
    const trips: number[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'defer-noevent.md',
      setupOverrides: { onReDeriveBackstop: (r) => trips.push(r) },
    });
    const beforeForceResolve = getMetrics().deriveTimingDeferForceResolved;
    try {
      rig.editFragment(
        '## Guide\n\nIntro.\n\n<Tabs>\n\n<Tab>\n\nStep one bod\n\n</Tab>\n\n</Tabs>\n',
      );
      rig.settle(1);
      rig.externalYtextEdit('poke', (yt) => yt.insert(yt.length, '\nTrailing.\n'));
      rig.echoFragmentEdit(rig.ytext.toString(), 'Step one bod', 'Step one body.', {
        advanceFreshness: false,
      });
      for (let i = 0; i < 30; i++) {
        rig.externalYtextEdit('src', (yt) => yt.insert(yt.length, `\nt-${i}\n`), {
          advanceFreshness: false,
        });
        if (getMetrics().deriveTimingDeferForceResolved > beforeForceResolve) break;
      }
      expect(getMetrics().deriveTimingDeferForceResolved).toBeGreaterThan(beforeForceResolve);
      expect(trips).toEqual([]);
    } finally {
      rig.cleanup();
    }
  });

  test('freeze scope: the B-direction is frozen while persistence stays live', () => {
    const trips: number[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'freeze-b.md',
      setupOverrides: { onReDeriveBackstop: (r) => trips.push(r) },
    });
    try {
      driveCycleUntilTrip(rig, trips);
      expect(trips.length).toBe(1);
      const frozenFragment = rig.serializeFragment();

      rig.seedSource('# Cycle\n\na fresh source edit B will not re-derive while frozen   \n');
      expect(rig.serializeFragment()).toBe(frozenFragment);
      expect(rig.ytext.toString()).toContain('a fresh source edit B will not re-derive');
    } finally {
      rig.cleanup();
    }
  });

  test('freeze scope: the A-direction stays live and a converging drain unfreezes the loop', () => {
    const trips: number[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'freeze-a.md',
      setupOverrides: { onReDeriveBackstop: (r) => trips.push(r) },
    });
    try {
      driveCycleUntilTrip(rig, trips);
      expect(trips.length).toBe(1);

      rig.editFragment('# Recovered\n\nwysiwyg edit converges the doc\n');
      expect(rig.ytext.toString()).toContain('wysiwyg edit converges the doc');
      rig.seedSource('# After\n\nsource edit re-derives after the unfreeze\n');
      expect(rig.serializeFragment()).toContain('source edit re-derives after the unfreeze');
    } finally {
      rig.cleanup();
    }
  });

  test('a refused merge that leaves the page converged unfreezes the loop', ({
    onTestFinished,
  }) => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('OK_RETHROW_BRIDGE_LOSS', undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warning.mockRestore());
    const trips: number[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'freeze-refusal.md',
      setupOverrides: { onReDeriveBackstop: (r) => trips.push(r), maxMergedSourceBytes: 1000 },
    });
    try {
      driveCycleUntilTrip(rig, trips);
      expect(trips.length).toBe(1);

      rig.seedSource('# Cycle\n\nsource written while frozen\n');
      rig.editFragment(`# Cycle\n\nalpha side of the loop\n\n${'x'.repeat(3000)}\n`);
      const refusals = warning.mock.calls.filter(([msg]) => String(msg).includes('"page-limit"'));
      expect(refusals).toHaveLength(1);
      expect(rig.serializeFragment()).toBe(rig.ytext.toString());

      rig.seedSource('# After\n\nsource edit re-derives after the refused drain\n');
      expect(rig.serializeFragment()).toContain('source edit re-derives after the refused drain');
    } finally {
      rig.cleanup();
    }
  });

  test('typing during a freeze persists — the user-edit path and Y.Text stay live while the B loop is frozen', () => {
    const trips: number[] = [];
    const rig = createBridgeRaceRig({
      documentPath: 'freeze-persists.md',
      setupOverrides: { onReDeriveBackstop: (r) => trips.push(r) },
    });
    try {
      driveCycleUntilTrip(rig, trips);
      expect(trips.length).toBe(1);
      const frozenFragment = rig.serializeFragment();

      rig.seedSource('# Cycle\n\ntyped into source while the loop is frozen — not lost   \n');
      expect(rig.serializeFragment()).toBe(frozenFragment);
      expect(rig.ytext.toString()).toContain(
        'typed into source while the loop is frozen — not lost',
      );

      rig.editFragment('# Typed\n\nwysiwyg content typed during the freeze reaches Y.Text\n');
      expect(rig.ytext.toString()).toContain(
        'wysiwyg content typed during the freeze reaches Y.Text',
      );
    } finally {
      rig.cleanup();
    }
  });

  test('kill-switch OFF: the loop churns unbounded with no trip; default-ON pinned', () => {
    const off: number[] = [];
    const rigOff = createBridgeRaceRig({
      documentPath: 'backstop-off.md',
      setupOverrides: { fixedPointBackstopEnabled: false, onReDeriveBackstop: (r) => off.push(r) },
    });
    try {
      for (let i = 0; i < 24; i++) rigOff.seedSource(cycleForm(i));
      expect(off).toEqual([]);
      expect(rigOff.serializeFragment()).toContain('bravo side of the loop');
    } finally {
      rigOff.cleanup();
    }

    const on: number[] = [];
    const rigOn = createBridgeRaceRig({
      documentPath: 'backstop-default.md',
      setupOverrides: { onReDeriveBackstop: (r) => on.push(r) },
    });
    try {
      driveCycleUntilTrip(rigOn, on);
      expect(on.length).toBe(1);
    } finally {
      rigOn.cleanup();
    }
  });
});
