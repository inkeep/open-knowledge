import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  type BridgeDeriveLossReporter,
  createDeriveLossReporter,
  DERIVE_LOSS_SITE_AGENT_UNDO,
  DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE,
  DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE,
} from './bridge-loss-detector.ts';
import { applyCommittedPublication } from './committed-publication.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { createFileIntakeDeriveLossObserver } from './file-intake-derive-loss.ts';
import {
  type LossCaptureEvent,
  LossCaptureRing,
  lossCaptureCurrentPath,
  parseLossCaptureLines,
} from './loss-capture.ts';
import {
  createWiredPreDrainRig,
  WIRED_PENDING_LINE,
  type WiredPreDrainRig,
} from './pre-drain-wired.test-helper.ts';
import { stageFileContent } from './staged-file-content.ts';

const lossAppendHold = vi.hoisted(() => ({
  path: null as string | null,
  release: null as Promise<void> | null,
  onEntered: null as (() => void) | null,
  onWritten: null as (() => void) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: (async (...args: Parameters<typeof actual.writeFile>) => {
      if (String(args[0]) !== lossAppendHold.path) return actual.writeFile(...args);
      const release = lossAppendHold.release;
      if (!release) throw new Error('loss append hold is not configured');
      lossAppendHold.onEntered?.();
      await release;
      await actual.writeFile(...args);
      lossAppendHold.onWritten?.();
    }) as typeof actual.writeFile,
  };
});

interface FloorHarness {
  readonly wired: WiredPreDrainRig;
  readonly reporter: BridgeDeriveLossReporter;
  readonly ring: LossCaptureRing;
  readonly projectRoot: string;
  readonly docName: string;
  deferCount(): number;
  stageDeferredKeystroke(): void;
  awaitDetectorTrip(): Promise<LossCaptureEvent | undefined>;
  cleanup(): Promise<void>;
}

interface FloorCleanupSignals {
  afterWiredCleanup?(): void;
  beforeRemove?(): Promise<void> | void;
}

async function createFloorHarness(
  docName: string,
  cleanupSignals: FloorCleanupSignals = {},
): Promise<FloorHarness> {
  const tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-defer-floor-'));
  const brainRoot = resolve(tmpDir, 'project');
  await mkdir(brainRoot, { recursive: true });
  const ring = new LossCaptureRing({ projectDir: brainRoot, maxBytes: 1_000_000 });
  const reporter = createDeriveLossReporter(ring);
  let defers = 0;
  const wired = await createWiredPreDrainRig({
    docName,
    reporter,
    setupOverrides: {
      onDeriveTimingDefer: () => {
        defers += 1;
      },
    },
  });

  return {
    wired,
    reporter,
    ring,
    projectRoot: brainRoot,
    docName,
    deferCount: () => defers,
    stageDeferredKeystroke: () => {
      wired.stageUnpropagatedKeystroke();
      const before = defers;
      wired.rig.externalYtextEdit(
        'source-write',
        (yt) => yt.insert(yt.length, '\nAnother source line.\n'),
        { advanceFreshness: false },
      );
      expect(defers).toBeGreaterThan(before);
      expect(wired.serializeFragment()).toContain(WIRED_PENDING_LINE);
      expect(wired.ytextString()).not.toContain(WIRED_PENDING_LINE);
    },
    awaitDetectorTrip: async () => {
      await ring.drain();
      const events = parseLossCaptureLines(
        readFileSync(lossCaptureCurrentPath(brainRoot), 'utf-8'),
      );
      return events.find((e) => e.event === 'detector-trip');
    },
    cleanup: async () => {
      await wired.cleanup();
      cleanupSignals.afterWiredCleanup?.();
      await ring.drain();
      await cleanupSignals.beforeRemove?.();
      await rm(tmpDir, { recursive: true, force: true });
    },
  };
}

async function expectDetectorTrip(h: FloorHarness, expectedSite: string): Promise<void> {
  const trip = await h.awaitDetectorTrip();
  expect(trip?.docName).toBe(h.docName);
  expect(trip?.site).toBe(expectedSite);
  expect(trip?.lostLen).toBeGreaterThan(0);
  expect(JSON.stringify(trip)).not.toContain(WIRED_PENDING_LINE);
}

describe('loss record after a derive-timing defer', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('agent append: the dropped deferred keystroke is recorded as a detector trip', async () => {
    const h = await createFloorHarness('floor-agent-append');
    try {
      h.stageDeferredKeystroke();

      h.wired.agentWriteWithPreDrain('An appended agent paragraph.', 'append');

      expect(h.wired.ytextString()).not.toContain(WIRED_PENDING_LINE);
      expect(h.wired.serializeFragment()).not.toContain(WIRED_PENDING_LINE);
      await expectDetectorTrip(h, DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE);
    } finally {
      await h.cleanup();
    }
  });

  test('agent replace: the dropped deferred keystroke is recorded as a detector trip', async () => {
    const h = await createFloorHarness('floor-agent-replace');
    try {
      h.stageDeferredKeystroke();

      h.wired.agentWriteWithPreDrain('## Replaced\n\nBrand new body.\n', 'replace');

      expect(h.wired.ytextString()).not.toContain(WIRED_PENDING_LINE);
      expect(h.wired.serializeFragment()).not.toContain(WIRED_PENDING_LINE);
      await expectDetectorTrip(h, DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE);
    } finally {
      await h.cleanup();
    }
  });

  test('agent undo of a single frame: the dropped deferred keystroke is recorded as a detector trip', async () => {
    const h = await createFloorHarness('floor-agent-undo');
    try {
      h.wired.agentWrite('Agent appended line.', 'append');
      expect(h.wired.ytextString()).toContain('Agent appended line.');

      h.stageDeferredKeystroke();

      expect(h.wired.agentUndo('last')).toBe(true);

      expect(h.wired.ytextString()).not.toContain('Agent appended line.');
      expect(h.wired.ytextString()).not.toContain(WIRED_PENDING_LINE);
      expect(h.wired.serializeFragment()).not.toContain(WIRED_PENDING_LINE);
      await expectDetectorTrip(h, DERIVE_LOSS_SITE_AGENT_UNDO);
    } finally {
      await h.cleanup();
    }
  });

  test('agent undo loss event finishes appending before its fixture is removed', async () => {
    const wiredCleaned = Promise.withResolvers<void>();
    const appendEntered = Promise.withResolvers<void>();
    const releaseAppend = Promise.withResolvers<void>();
    const appendWritten = Promise.withResolvers<void>();
    let appendFinished = false;
    let removedBeforeLossWriteFinished = false;
    let eventBeforeRemove: LossCaptureEvent | undefined;
    let h: FloorHarness;
    h = await createFloorHarness('floor-agent-undo-loss-append', {
      afterWiredCleanup: wiredCleaned.resolve,
      beforeRemove: async () => {
        removedBeforeLossWriteFinished = !appendFinished;
        await releaseAppend.promise;
        await h.ring.drain();
        const events = parseLossCaptureLines(
          readFileSync(lossCaptureCurrentPath(h.projectRoot), 'utf-8'),
        );
        eventBeforeRemove = events.find(
          (event) => event.event === 'detector-trip' && event.docName === h.docName,
        );
      },
    });
    lossAppendHold.path = lossCaptureCurrentPath(h.projectRoot);
    lossAppendHold.release = releaseAppend.promise;
    lossAppendHold.onEntered = appendEntered.resolve;
    lossAppendHold.onWritten = () => {
      appendFinished = true;
      appendWritten.resolve();
    };
    let cleanup: Promise<void> | undefined;
    try {
      h.wired.agentWrite('Agent appended line.', 'append');
      h.stageDeferredKeystroke();
      expect(h.wired.agentUndo('last')).toBe(true);
      cleanup = h.cleanup();

      await wiredCleaned.promise;
      await appendEntered.promise;
      releaseAppend.resolve();
      await appendWritten.promise;
      await cleanup;

      expect(eventBeforeRemove?.site).toBe(DERIVE_LOSS_SITE_AGENT_UNDO);
      expect(removedBeforeLossWriteFinished).toBe(false);
    } finally {
      releaseAppend.resolve();
      try {
        await h.ring.drain();
        if (cleanup) await cleanup;
        else await h.cleanup();
      } finally {
        lossAppendHold.path = null;
        lossAppendHold.release = null;
        lossAppendHold.onEntered = null;
        lossAppendHold.onWritten = null;
      }
    }
  });

  test('folder file intake: the dropped deferred keystroke is recorded as a detector trip', async () => {
    const h = await createFloorHarness('floor-file-intake');
    try {
      h.stageDeferredKeystroke();

      const committed = stageFileContent(
        Y.encodeStateAsUpdate(h.wired.doc),
        '## Guide\n\nRewritten from disk.\n',
      );
      const observer = createFileIntakeDeriveLossObserver(
        h.reporter,
        h.docName,
        h.wired.doc,
        undefined,
      );
      expect(observer).toBeDefined();
      observer?.observe(() =>
        applyCommittedPublication(
          h.wired.doc,
          h.docName,
          committed,
          createDocExtensions(),
          undefined,
        ),
      );
      observer?.settle();

      expect(h.wired.ytextString()).not.toContain(WIRED_PENDING_LINE);
      expect(h.wired.serializeFragment()).not.toContain(WIRED_PENDING_LINE);
      await expectDetectorTrip(h, DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE);
    } finally {
      await h.cleanup();
    }
  });
});
