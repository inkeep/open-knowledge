import { sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { updateYFragment } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  type BridgeDeriveLossReporter,
  type DeriveLossObservation,
  detectPairedIntakeLoss,
} from './bridge-loss-detector.ts';
import {
  PAIRED_INTAKE_DETECTION,
  type PairedIntakeDetectionMode,
} from './bridge-loss-suppression.ts';
import { applyCommittedPublication } from './committed-publication.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { createFileIntakeDeriveLossObserver } from './file-intake-derive-loss.ts';
import { mdManager } from './md-manager.ts';
import { createWiredPreDrainRig, WIRED_PENDING_LINE } from './pre-drain-wired.test-helper.ts';
import { stageFileContentInto } from './staged-file-content.ts';

const schema = getSchema(sharedExtensions);

function withMode(origin: string, mode: PairedIntakeDetectionMode, fn: () => void): void;
function withMode(
  origin: string,
  mode: PairedIntakeDetectionMode,
  fn: () => Promise<void>,
): Promise<void>;
function withMode(
  origin: string,
  mode: PairedIntakeDetectionMode,
  fn: () => void | Promise<void>,
): void | Promise<void> {
  const entry = PAIRED_INTAKE_DETECTION[origin];
  if (!entry) throw new Error(`unclassified paired origin: ${origin}`);
  const previous = entry.mode;
  entry.mode = mode;
  const restore = () => {
    entry.mode = previous;
  };
  try {
    const out = fn();
    if (out instanceof Promise) return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function lossCollector(): { trips: DeriveLossObservation[]; reporter: BridgeDeriveLossReporter } {
  const trips: DeriveLossObservation[] = [];
  return {
    trips,
    reporter: (_docName, obs) => {
      if (detectPairedIntakeLoss(obs).length > 0) trips.push(obs);
    },
  };
}

describe('paired-intake detection follows the registry at every wired site', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('agent-undo: reclassifying to suppress actually stops the undo-derive detection', async () => {
    const on = lossCollector();
    const rigOn = await createWiredPreDrainRig({
      docName: 'undo-detect.md',
      reporter: on.reporter,
      setupOverrides: { preDrainEnabled: false },
    });
    try {
      rigOn.agentWrite('Agent appended line.', 'append');
      rigOn.stageUnpropagatedKeystroke();
      expect(rigOn.serializeFragment()).toContain(WIRED_PENDING_LINE);
      rigOn.agentUndo('last');
      expect(on.trips.length).toBeGreaterThan(0);
    } finally {
      await rigOn.cleanup();
    }

    const off = lossCollector();
    const rigOff = await createWiredPreDrainRig({
      docName: 'undo-suppress.md',
      reporter: off.reporter,
      setupOverrides: { preDrainEnabled: false },
    });
    try {
      await withMode('agent-undo', 'suppress', async () => {
        rigOff.agentWrite('Agent appended line.', 'append');
        rigOff.stageUnpropagatedKeystroke();
        expect(rigOff.serializeFragment()).toContain(WIRED_PENDING_LINE);
        rigOff.agentUndo('last');
      });
      expect(off.trips).toEqual([]);
    } finally {
      await rigOff.cleanup();
    }
  });

  test('agent-write: reclassifying to suppress actually stops the write-intake detection', async () => {
    const on = lossCollector();
    const rigOn = await createWiredPreDrainRig({
      docName: 'write-detect.md',
      reporter: on.reporter,
      setupOverrides: { preDrainEnabled: false },
    });
    try {
      rigOn.stageUnpropagatedKeystroke();
      rigOn.agentWrite('## Replaced\n\nBrand new body.\n', 'replace');
      expect(on.trips.length).toBeGreaterThan(0);
    } finally {
      await rigOn.cleanup();
    }

    const off = lossCollector();
    const rigOff = await createWiredPreDrainRig({
      docName: 'write-suppress.md',
      reporter: off.reporter,
      setupOverrides: { preDrainEnabled: false },
    });
    try {
      await withMode('agent-write', 'suppress', async () => {
        rigOff.stageUnpropagatedKeystroke();
        rigOff.agentWrite('## Replaced\n\nBrand new body.\n', 'replace');
      });
      expect(off.trips).toEqual([]);
    } finally {
      await rigOff.cleanup();
    }
  });

  test('committed-publication: reclassifying to suppress actually stops the store-publish detection', () => {
    const base = '# Notes\n\nFirst paragraph.\n';
    const publishOver = (docName: string, reporter: BridgeDeriveLossReporter): void => {
      const resident = new Y.Doc();
      const log = new Y.Doc();
      try {
        stageFileContentInto(resident, base);
        Y.applyUpdate(log, Y.encodeStateAsUpdate(resident));
        resident.transact(() => {
          updateYFragment(
            resident,
            resident.getXmlFragment('default'),
            schema.nodeFromJSON(
              mdManager.parse(`${base}\nA keystroke that never reached Y.Text.\n`),
            ),
            { mapping: new Map(), isOMark: new Map() },
          );
        }, 'wysiwyg');
        stageFileContentInto(log, '# Notes\n\nEdited on disk.\n');
        const publish = () =>
          applyCommittedPublication(
            resident,
            docName,
            Y.encodeStateAsUpdate(log),
            createDocExtensions(),
            undefined,
          );
        const observer = createFileIntakeDeriveLossObserver(reporter, docName, resident, undefined);
        if (observer === undefined) publish();
        else {
          observer.observe(publish);
          observer.settle();
        }
      } finally {
        resident.destroy();
        log.destroy();
      }
    };

    const on = lossCollector();
    publishOver('publish-detect', on.reporter);
    expect(on.trips.length).toBeGreaterThan(0);

    const off = lossCollector();
    withMode('committed-publication', 'suppress', () => {
      publishOver('publish-suppress', off.reporter);
    });
    expect(off.trips).toEqual([]);
  });
});
