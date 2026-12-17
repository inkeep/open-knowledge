import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as Y from 'yjs';
import { createDeriveLossReporter } from './bridge-loss-detector.ts';
import { LossCaptureRing, lossCaptureCurrentPath, parseLossCaptureLines } from './loss-capture.ts';
import {
  createWiredPreDrainRig,
  WIRED_PENDING_LINE,
  WIRED_STALE_LINE,
} from './pre-drain-wired.test-helper.ts';
import { getPreDrainController, OBSERVER_SYNC_ORIGIN } from './server-observers.ts';

describe('pre-drain paired-vector arms (H15)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('CROSS-BLOCK undo: the pending keystroke survives in Y.Text and the re-derived fragment', async () => {
    const rig = await createWiredPreDrainRig({ documentPath: 'cross-undo.md' });
    try {
      rig.agentWrite('Agent appended line.', 'append');
      expect(rig.ytextString()).toContain('Agent appended line.');

      rig.stageUnpropagatedKeystroke();
      expect(rig.serializeFragment()).toContain(WIRED_PENDING_LINE);
      expect(rig.ytextString()).not.toContain(WIRED_PENDING_LINE);

      const undone = rig.agentUndo('last');

      expect(undone).toBe(true);
      expect(rig.ytextString()).toContain(WIRED_PENDING_LINE);
      expect(rig.serializeFragment()).toContain(WIRED_PENDING_LINE);
      expect(rig.ytextString()).not.toContain('Agent appended line.');
      expect(rig.serializeFragment()).not.toContain('Agent appended line.');
    } finally {
      await rig.cleanup();
    }
  });

  test('CROSS-BLOCK agent append: the pending keystroke survives and the append lands', async () => {
    const rig = await createWiredPreDrainRig({ documentPath: 'cross-append.md' });
    try {
      rig.stageUnpropagatedKeystroke();
      expect(rig.serializeFragment()).toContain(WIRED_PENDING_LINE);
      expect(rig.ytextString()).not.toContain(WIRED_PENDING_LINE);

      rig.agentWriteWithPreDrain('A fresh agent paragraph.', 'append');

      expect(rig.ytextString()).toContain(WIRED_PENDING_LINE);
      expect(rig.serializeFragment()).toContain(WIRED_PENDING_LINE);
      expect(rig.ytextString()).toContain('A fresh agent paragraph.');
    } finally {
      await rig.cleanup();
    }
  });

  test('CROSS-BLOCK agent append: the pre-drain flush writes only the pending keystroke characters', async () => {
    const staleLine = `${Array.from({ length: 3000 }, (_, i) => `word${i}`).join(' ')} bod`;
    const pendingLine = `${staleLine}y.`;
    const rig = await createWiredPreDrainRig({
      documentPath: 'cross-append-bytes.md',
      base: `## Guide\n\n<Tabs>\n  <Tab>\n    ${staleLine}\n  </Tab>\n</Tabs>\n\nTail paragraph.\n`,
      staleLine,
      pendingLine,
    });
    try {
      rig.stageUnpropagatedKeystroke();
      expect(rig.ytextString()).not.toContain(pendingLine);
      const flushed = { inserted: '', deleted: 0 };
      const onText = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
        if (transaction.origin !== OBSERVER_SYNC_ORIGIN) return;
        for (const op of event.changes.delta) {
          if (typeof op.insert === 'string') flushed.inserted += op.insert;
          if (op.delete) flushed.deleted += op.delete;
        }
      };
      rig.rig.ytext.observe(onText);
      try {
        rig.agentWriteWithPreDrain('A fresh agent paragraph.', 'append');
      } finally {
        rig.rig.ytext.unobserve(onText);
      }

      expect(flushed).toEqual({ inserted: 'y.', deleted: 0 });
      expect(rig.ytextString()).toContain(pendingLine);
      expect(rig.ytextString()).toContain('A fresh agent paragraph.');
    } finally {
      await rig.cleanup();
    }
  });

  test('kill-switch OFF: the cross-block keystroke is NOT flushed (left for the floor)', async () => {
    const rig = await createWiredPreDrainRig({
      documentPath: 'kill-off.md',
      setupOverrides: { preDrainEnabled: false },
    });
    try {
      rig.agentWrite('Agent appended line.', 'append');
      rig.stageUnpropagatedKeystroke();
      expect(rig.serializeFragment()).toContain(WIRED_PENDING_LINE);

      rig.agentUndo('last');

      expect(rig.ytextString()).not.toContain(WIRED_PENDING_LINE);
      expect(rig.serializeFragment()).not.toContain(WIRED_PENDING_LINE);
    } finally {
      await rig.cleanup();
    }
  });

  test('dirty-flag gating: a clean paired op short-circuits without a discriminator pass', async () => {
    const rig = await createWiredPreDrainRig({ documentPath: 'clean-op.md' });
    try {
      const controller = getPreDrainController(rig.doc);
      expect(controller).toBeDefined();
      const verdict = controller?.preDrain({
        kind: 'agent-write',
        composedBody: 'anything',
        writeKind: 'append',
      });
      expect(verdict?.reason).toBe('skip-no-pending');
      expect(verdict?.preDrain).toBe(false);
    } finally {
      await rig.cleanup();
    }
  });

  test('INERT on replace-intent: a whole-doc replace op declines and never flushes', async () => {
    const rig = await createWiredPreDrainRig({ documentPath: 'replace-inert.md' });
    try {
      rig.stageUnpropagatedKeystroke();
      const before = rig.ytextString();
      expect(before).toContain(WIRED_STALE_LINE);
      expect(before).not.toContain(WIRED_PENDING_LINE);

      const verdict = getPreDrainController(rig.doc)?.preDrain({
        kind: 'agent-write',
        composedBody: '## Replaced\n\nBrand new body.\n',
        writeKind: 'replace',
      });

      expect(verdict?.preDrain).toBe(false);
      expect(rig.ytextString()).toBe(before);
      expect(rig.ytextString()).not.toContain(WIRED_PENDING_LINE);
    } finally {
      await rig.cleanup();
    }
  });

  test('NO-TARGET: an undo with an empty stack neither flushes nor throws', async () => {
    const rig = await createWiredPreDrainRig({ documentPath: 'no-target.md' });
    try {
      rig.stageUnpropagatedKeystroke();
      const before = rig.ytextString();

      const undone = rig.agentUndo('last');

      expect(undone).toBe(false);
      expect(rig.ytextString()).toBe(before);
    } finally {
      await rig.cleanup();
    }
  });

  test('SAME-BLOCK / overlap: a replace over the pending content records a detector trip', async () => {
    const tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-pre-drain-floor-'));
    const brainRoot = resolve(tmpDir, 'project');
    await mkdir(brainRoot, { recursive: true });
    const ring = new LossCaptureRing({ projectDir: brainRoot, maxBytes: 1_000_000 });
    const rig = await createWiredPreDrainRig({
      documentPath: 'overlap',
      reporter: createDeriveLossReporter(ring),
    });
    try {
      rig.stageUnpropagatedKeystroke();
      expect(rig.serializeFragment()).toContain(WIRED_PENDING_LINE);

      rig.agentWriteWithPreDrain('## Replaced\n\nBrand new body.\n', 'replace');

      await ring.drain();
      const trip = parseLossCaptureLines(
        readFileSync(lossCaptureCurrentPath(brainRoot), 'utf-8'),
      ).find((e) => e.event === 'detector-trip');
      expect(trip?.documentPath).toBe('overlap');
      expect(trip?.lostLen).toBeGreaterThan(0);
      expect(JSON.stringify(trip)).not.toContain(WIRED_PENDING_LINE);
    } finally {
      await rig.cleanup();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('pre-drain frontmatter-ambiguity decline', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('a pending doc-start rule pair declines the flush instead of writing un-adjusted bytes', async () => {
    const rig = await createWiredPreDrainRig({ documentPath: 'fm-ambiguous-predrain.md' });
    try {
      rig.rig.seedSource('seed body\n');
      rig.rig.externalYtextEdit('poke', (yt) => {
        yt.insert(yt.length, 'trailing\n');
      });
      rig.rig.editFragment('---\n\nx\n\n---\n\nseed body\n', { advanceFreshness: false });

      const pending = rig.serializeFragment();
      expect(pending.startsWith('---')).toBe(true);
      expect(rig.ytextString().startsWith('---')).toBe(false);

      const verdict = getPreDrainController(rig.doc)?.preDrain({
        kind: 'agent-write',
        composedBody: 'anything',
        writeKind: 'append',
      });
      expect(verdict?.preDrain).toBe(false);
      expect(verdict?.reason).toBe('checkpoint-fm-ambiguous');

      expect(rig.ytextString().startsWith('---')).toBe(false);
    } finally {
      await rig.cleanup();
    }
  });
});

describe('pre-drain on a page with frontmatter', () => {
  const FRONTMATTER = '---\ntitle: T\n---\n';

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    ['two blank lines', '\n\n'],
    ['three blank lines', '\n\n\n'],
  ])(
    'an agent append flushing a keystroke keeps the %s after the frontmatter',
    async (_name, blankRun) => {
      const rig = await createWiredPreDrainRig({
        documentPath: 'fm-blank-lines.md',
        base: 'Intro paragraph.\n\nStep one bod\n\nTail paragraph.\n',
      });
      try {
        rig.rig.externalYtextEdit('frontmatter', (yt) => yt.insert(0, FRONTMATTER + blankRun));
        rig.rig.settle(2);
        rig.rig.externalYtextEdit('poke', (yt) => yt.insert(yt.length, '\nTrailing note.\n'));
        const bodyAfterBoundaryLine = rig.ytextString().slice(FRONTMATTER.length + 1);
        rig.rig.echoFragmentEdit(bodyAfterBoundaryLine, WIRED_STALE_LINE, WIRED_PENDING_LINE, {
          advanceFreshness: false,
        });

        rig.agentWriteWithPreDrain('A fresh agent paragraph.', 'append');

        expect(rig.ytextString()).toBe(
          `${FRONTMATTER}${blankRun}Intro paragraph.\n\n${WIRED_PENDING_LINE}\n\nTail paragraph.\n\nTrailing note.\n\nA fresh agent paragraph.`,
        );
      } finally {
        await rig.cleanup();
      }
    },
  );
});
