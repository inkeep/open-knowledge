import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { normalizeBridge, pendingContentLines, stripFrontmatter } from '@inkeep/openknowledge-core';
import { updateYFragment } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  composeAndWriteRawBody,
  deriveFragmentFromYtext,
  replaceRawBody,
} from './bridge-intake.ts';
import {
  type BridgeDeriveLossReporter,
  createDeriveLossReporter,
  DERIVE_LOSS_SITE_AGENT_UNDO,
  DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE,
  DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE,
  type DeriveLossObservation,
  detectApplyArmDrop,
  detectDeriveLoss,
  detectPairedIntakeLoss,
} from './bridge-loss-detector.ts';
import { applyCommittedPublication } from './committed-publication.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { createFileIntakeDeriveLossObserver } from './file-intake-derive-loss.ts';
import { LossCaptureRing, lossCaptureCurrentPath, parseLossCaptureLines } from './loss-capture.ts';
import { mdManager, schema } from './md-manager.ts';
import { getMetrics } from './metrics.ts';
import {
  createWiredPreDrainRig,
  WIRED_PENDING_LINE,
  WIRED_STALE_LINE,
} from './pre-drain-wired.test-helper.ts';
import { setupServerObservers } from './server-observers.ts';
import { stageFileContent } from './staged-file-content.ts';

type RingEvent = ReturnType<typeof parseLossCaptureLines>[number];

async function pollForEvent(
  brainDir: string,
  ring: LossCaptureRing,
  predicate: (e: RingEvent) => boolean,
  timeoutMs = 5000,
): Promise<RingEvent> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await ring.drain();
    try {
      const events = parseLossCaptureLines(readFileSync(lossCaptureCurrentPath(brainDir), 'utf-8'));
      const found = events.find(predicate);
      if (found) return found;
    } catch {}
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for loss-ring event');
}

function buildFragment(doc: Y.Doc, body: string): void {
  const xf = doc.getXmlFragment('default');
  const pm = schema.nodeFromJSON(mdManager.parseWithFallback(body, undefined));
  doc.transact(() => updateYFragment(doc, xf, pm, { mapping: new Map(), isOMark: new Map() }));
}

function seedDivergedDoc(syncedMd: string, pendingBody: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getText('source').insert(0, syncedMd);
  buildFragment(doc, stripFrontmatter(syncedMd).body);
  buildFragment(doc, pendingBody);
  return doc;
}

interface LossReporterRig {
  readonly projectRoot: string;
  readonly ring: LossCaptureRing;
  readonly reporter: BridgeDeriveLossReporter;
}

async function setupLossReporter(tmpDir: string): Promise<LossReporterRig> {
  const brainRoot = resolve(tmpDir, 'project');
  await mkdir(brainRoot, { recursive: true });
  const ring = new LossCaptureRing({ projectDir: brainRoot, maxBytes: 1_000_000 });
  return { projectRoot: brainRoot, ring, reporter: createDeriveLossReporter(ring) };
}

describe('detectDeriveLoss (the twin verdict)', () => {
  it('flags a never-propagated fragment line that both twins lack', () => {
    const obs: DeriveLossObservation = {
      pendingBody: 'Shared body\n\nPending keystroke',
      baselineBody: 'Shared body',
      ytextDerivedBody: 'Shared body',
      rebuiltBody: 'Shared body',
    };
    expect(detectDeriveLoss(obs)).toEqual(['Pending keystroke']);
  });

  it('does NOT flag content the operation legitimately removed (an intended undo)', () => {
    const obs: DeriveLossObservation = {
      pendingBody: 'Line A\n\nLine B',
      baselineBody: 'Line A\n\nLine B',
      ytextDerivedBody: 'Line A',
      rebuiltBody: 'Line A',
    };
    expect(detectDeriveLoss(obs)).toEqual([]);
  });

  it('returns empty when the rebuild preserved the at-risk content', () => {
    const obs: DeriveLossObservation = {
      pendingBody: 'Shared body\n\nKept line',
      baselineBody: 'Shared body',
      ytextDerivedBody: 'Shared body\n\nKept line',
      rebuiltBody: 'Shared body\n\nKept line',
    };
    expect(detectDeriveLoss(obs)).toEqual([]);
  });

  it('catches a loss via the independent twin when one representation is blind', () => {
    const obs: DeriveLossObservation = {
      pendingBody: 'Shared body\n\nPending keystroke',
      baselineBody: 'Shared body',
      ytextDerivedBody: 'Shared body',
      rebuiltBody: 'Shared body\n\nPending keystroke',
    };
    expect(detectDeriveLoss(obs)).toEqual(['Pending keystroke']);
  });
});

describe('deriveFragmentFromYtext observation', () => {
  it('reports the un-propagated fragment content the derive discards', () => {
    const doc = seedDivergedDoc(
      '# Title\n\nOriginal line',
      '# Title\n\nOriginal line\n\nPending keystroke',
    );
    let captured: DeriveLossObservation | undefined;
    const baselineFullMd = doc.getText('source').toString();
    doc.transact(() => {
      deriveFragmentFromYtext(doc, undefined, {
        report: (obs) => {
          captured = obs;
        },
        baselineFullMd,
      });
    });
    expect(captured).toBeDefined();
    const dropped = detectDeriveLoss(captured as DeriveLossObservation);
    expect(dropped).toContain('Pending keystroke');
    doc.destroy();
  });

  it('reports no loss for an ordinary in-sync derive', () => {
    const md = '# Title\n\nOnly line';
    const doc = new Y.Doc();
    doc.getText('source').insert(0, md);
    buildFragment(doc, stripFrontmatter(md).body);
    let captured: DeriveLossObservation | undefined;
    const baselineFullMd = doc.getText('source').toString();
    doc.transact(() => {
      deriveFragmentFromYtext(doc, undefined, {
        report: (obs) => {
          captured = obs;
        },
        baselineFullMd,
      });
    });
    expect(captured).toBeDefined();
    expect(detectDeriveLoss(captured as DeriveLossObservation)).toEqual([]);
    doc.destroy();
  });
});

describe('createDeriveLossReporter (loss ring)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-derive-loss-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('records a detector-trip event when the derive drops content', async () => {
    const { projectRoot: brainRoot, ring, reporter } = await setupLossReporter(tmpDir);

    const doc = seedDivergedDoc('# Title\n\nOriginal', '# Title\n\nOriginal\n\nPending keystroke');
    const baselineFullMd = doc.getText('source').toString();
    doc.transact(() => {
      deriveFragmentFromYtext(doc, undefined, {
        report: (obs) => reporter('intro', obs, 'agent-1'),
        baselineFullMd,
      });
    });
    doc.destroy();

    const trip = await pollForEvent(brainRoot, ring, (e) => e.event === 'detector-trip');
    expect(trip).toBeDefined();
    expect(trip?.direction).toBe('b');
    expect(trip?.docName).toBe('intro');
    expect(typeof trip?.lostLen).toBe('number');
    expect(trip?.digest).toBeTruthy();
  });

  it('records nothing when the derive preserved all content', async () => {
    const { projectRoot: brainRoot, ring, reporter } = await setupLossReporter(tmpDir);

    const md = '# Title\n\nOnly line';
    const doc = new Y.Doc();
    doc.getText('source').insert(0, md);
    buildFragment(doc, stripFrontmatter(md).body);
    const baselineFullMd = doc.getText('source').toString();
    doc.transact(() => {
      deriveFragmentFromYtext(doc, undefined, {
        report: (obs) => reporter('intro', obs),
        baselineFullMd,
      });
    });
    doc.destroy();

    await new Promise((r) => setTimeout(r, 0));
    await ring.drain();

    let events: ReturnType<typeof parseLossCaptureLines> = [];
    try {
      events = parseLossCaptureLines(readFileSync(lossCaptureCurrentPath(brainRoot), 'utf-8'));
    } catch {}
    expect(events.filter((e) => e.event === 'detector-trip')).toEqual([]);
  });
});

describe('detectApplyArmDrop (Observer-A apply verdict)', () => {
  it('flags a substantive line the applied Y.Text dropped', () => {
    const md = '# Title\n\nLine one\n\nLine two\n\nLine three';
    const applied = '# Title\n\nLine one\n\nLine three';
    expect(detectApplyArmDrop(md, normalizeBridge(md), applied, normalizeBridge(applied))).toEqual([
      'Line two',
    ]);
  });

  it('returns empty for a byte-identical apply', () => {
    const md = '# Title\n\nBody line';
    expect(detectApplyArmDrop(md, normalizeBridge(md), md, normalizeBridge(md))).toEqual([]);
  });

  it('does not flag a normalization-only difference (raw vs canonical form)', () => {
    const canonical = 'A paragraph\n\nAnother paragraph';
    const raw = 'A paragraph\n\n\n\nAnother paragraph';
    expect(normalizeBridge(raw)).toBe(normalizeBridge(canonical));
    expect(
      detectApplyArmDrop(canonical, normalizeBridge(canonical), raw, normalizeBridge(raw)),
    ).toEqual([]);
  });
});

describe('Observer-A apply post-condition (real drain)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-apply-loss-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeInjector(target: string): (yt: Y.Text) => void {
    let fired = false;
    return (yt) => {
      if (fired) return;
      const idx = yt.toString().indexOf(target);
      if (idx >= 0) {
        yt.delete(idx, target.length);
        fired = true;
      }
    };
  }

  it('emits a detector-trip when an apply arm drops content', async () => {
    const brainRoot = resolve(tmpDir, 'project');
    await mkdir(brainRoot, { recursive: true });
    const ring = new LossCaptureRing({ projectDir: brainRoot, maxBytes: 1_000_000 });

    const doc = new Y.Doc();
    const ytext = doc.getText('source');
    const xf = doc.getXmlFragment('default');
    ytext.insert(0, '# Title\n\nLine one\n\nLine two');
    buildFragment(doc, '# Title\n\nLine one\n\nLine two');

    const cleanup = setupServerObservers({
      doc,
      xmlFragment: xf,
      ytext,
      mdManager,
      schema,
      docName: 'intro',
      lossDetectorEnabled: true,
      lossRing: ring,
      __testApplyLossInjector: makeInjector('Line two'),
    });
    const before = getMetrics().observerAApplyLoss;

    buildFragment(doc, '# Title\n\nLine one\n\nLine two\n\nLine three');

    const trip = await pollForEvent(
      brainRoot,
      ring,
      (e) => e.event === 'detector-trip' && e.direction === 'a',
    );
    expect(getMetrics().observerAApplyLoss).toBe(before + 1);
    expect(trip.docName).toBe('intro');
    expect(trip.site).toBe('observer-a-apply');
    expect(trip.lostLen).toBe('Line two'.length);
    expect(JSON.stringify(trip)).not.toContain('Line two');

    cleanup();
    doc.destroy();
  });

  it('does not trip when the loss-detector kill-switch is off', async () => {
    const brainRoot = resolve(tmpDir, 'project');
    await mkdir(brainRoot, { recursive: true });
    const ring = new LossCaptureRing({ projectDir: brainRoot, maxBytes: 1_000_000 });

    const doc = new Y.Doc();
    const ytext = doc.getText('source');
    const xf = doc.getXmlFragment('default');
    ytext.insert(0, '# Title\n\nLine one\n\nLine two');
    buildFragment(doc, '# Title\n\nLine one\n\nLine two');

    const cleanup = setupServerObservers({
      doc,
      xmlFragment: xf,
      ytext,
      mdManager,
      schema,
      docName: 'intro',
      lossDetectorEnabled: false,
      lossRing: ring,
      __testApplyLossInjector: makeInjector('Line two'),
    });

    buildFragment(doc, '# Title\n\nLine one\n\nLine two\n\nLine three');

    await new Promise((r) => setTimeout(r, 100));
    await ring.drain();
    let events: RingEvent[] = [];
    try {
      events = parseLossCaptureLines(readFileSync(lossCaptureCurrentPath(brainRoot), 'utf-8'));
    } catch {}
    expect(events.filter((e) => e.event === 'detector-trip')).toEqual([]);

    cleanup();
    doc.destroy();
  });
});

describe('paired-intake derive-loss (composeAndWriteRawBody / replaceRawBody, loss ring)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-paired-intake-loss-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function assertNoTrip(brainRoot: string, ring: LossCaptureRing): Promise<void> {
    await new Promise((r) => setTimeout(r, 0));
    await ring.drain();
    let events: RingEvent[] = [];
    try {
      events = parseLossCaptureLines(readFileSync(lossCaptureCurrentPath(brainRoot), 'utf-8'));
    } catch {}
    expect(events.filter((e) => e.event === 'detector-trip')).toEqual([]);
  }

  it('file-watcher intake: a disk write that drops un-propagated fragment content trips', async () => {
    const { projectRoot: brainRoot, ring, reporter } = await setupLossReporter(tmpDir);
    const doc = seedDivergedDoc('# Title\n\nOriginal', '# Title\n\nOriginal\n\nPending keystroke');
    const baselineFullMd = doc.getText('source').toString();
    doc.transact(() => {
      composeAndWriteRawBody(
        doc,
        '# Title\n\nOriginal edited on disk',
        'file-watcher',
        undefined,
        undefined,
        {
          report: (obs) =>
            reporter('intro', obs, 'file-system', DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE),
          baselineFullMd,
        },
      );
    });
    doc.destroy();

    const trip = await pollForEvent(
      brainRoot,
      ring,
      (e) => e.event === 'detector-trip' && e.site === DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE,
    );
    expect(trip.direction).toBe('b');
    expect(trip.docName).toBe('intro');
    expect(trip.writerId).toBe('file-system');
    expect(typeof trip.lostLen).toBe('number');
    expect(trip.digest).toBeTruthy();
    expect(JSON.stringify(trip)).not.toContain('Pending keystroke');
  });

  it('file-watcher intake: a clean doc (fragment == Y.Text) does not trip', async () => {
    const { projectRoot: brainRoot, ring, reporter } = await setupLossReporter(tmpDir);
    const md = '# Title\n\nOnly line';
    const doc = new Y.Doc();
    doc.getText('source').insert(0, md);
    buildFragment(doc, stripFrontmatter(md).body);
    const baselineFullMd = doc.getText('source').toString();
    doc.transact(() => {
      composeAndWriteRawBody(
        doc,
        '# Title\n\nOnly line edited',
        'file-watcher',
        undefined,
        undefined,
        {
          report: (obs) =>
            reporter('intro', obs, 'file-system', DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE),
          baselineFullMd,
        },
      );
    });
    doc.destroy();
    await assertNoTrip(brainRoot, ring);
  });

  it('agent-write intake (replaceRawBody): an overwrite that drops un-propagated content trips with the agent-write site', async () => {
    const { projectRoot: brainRoot, ring, reporter } = await setupLossReporter(tmpDir);
    const doc = seedDivergedDoc('# Title\n\nOriginal', '# Title\n\nOriginal\n\nPending keystroke');
    const baselineFullMd = doc.getText('source').toString();
    doc.transact(() => {
      replaceRawBody(doc, '# Title\n\nAgent replacement', undefined, undefined, {
        report: (obs) => reporter('intro', obs, 'agent-1', DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE),
        baselineFullMd,
      });
    });
    doc.destroy();

    const trip = await pollForEvent(
      brainRoot,
      ring,
      (e) => e.event === 'detector-trip' && e.site === DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE,
    );
    expect(trip.direction).toBe('b');
    expect(trip.writerId).toBe('agent-1');
  });

  it('agent-write intake: an overwrite that keeps the pending content does not trip', async () => {
    const { projectRoot: brainRoot, ring, reporter } = await setupLossReporter(tmpDir);
    const doc = seedDivergedDoc('# Title\n\nOriginal', '# Title\n\nOriginal\n\nPending keystroke');
    const baselineFullMd = doc.getText('source').toString();
    doc.transact(() => {
      replaceRawBody(
        doc,
        '# Title\n\nOriginal\n\nPending keystroke\n\nAgent added',
        undefined,
        undefined,
        {
          report: (obs) => reporter('intro', obs, 'agent-1', DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE),
          baselineFullMd,
        },
      );
    });
    doc.destroy();
    await assertNoTrip(brainRoot, ring);
  });

  it('the folder file intake observer forwards the reporter and the file-watcher detector fires', async () => {
    const { projectRoot: brainRoot, ring, reporter } = await setupLossReporter(tmpDir);
    const doc = seedDivergedDoc('# Title\n\nOriginal', '# Title\n\nOriginal\n\nPending keystroke');
    const committed = stageFileContent(
      Y.encodeStateAsUpdate(doc),
      '# Title\n\nOriginal edited on disk',
    );
    const observer = createFileIntakeDeriveLossObserver(reporter, 'intro', doc, undefined);
    expect(observer).toBeDefined();
    observer?.observe(() =>
      applyCommittedPublication(doc, 'intro', committed, createDocExtensions(), undefined),
    );
    observer?.settle();

    const trip = await pollForEvent(
      brainRoot,
      ring,
      (e) => e.event === 'detector-trip' && e.site === DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE,
    );
    expect(trip.direction).toBe('b');
    expect(trip.docName).toBe('intro');
    doc.destroy();
  });

  it('a suppress-classified paired write (no detect option) never trips, even on a dirty fragment', async () => {
    const { projectRoot: brainRoot, ring } = await setupLossReporter(tmpDir);
    const doc = seedDivergedDoc('# Title\n\nOriginal', '# Title\n\nOriginal\n\nPending keystroke');
    doc.transact(() => {
      replaceRawBody(doc, '# Title\n\nRolled back to an older version');
    });
    doc.destroy();
    await assertNoTrip(brainRoot, ring);
  });
});

describe('detectPairedIntakeLoss (the line-predicate floor)', () => {
  const INTRA_LINE_STOMP: DeriveLossObservation = {
    pendingBody: 'Deploy the staging server now.',
    baselineBody: 'Deploy the server now.',
    ytextDerivedBody: 'Restart the staging cluster later.',
    rebuiltBody: 'Restart the staging cluster later.',
  };

  it('flags an intra-line stomp the substring twin filters away', () => {
    expect(detectDeriveLoss(INTRA_LINE_STOMP)).toEqual([]);
    expect(detectPairedIntakeLoss(INTRA_LINE_STOMP)).toContain('Deploy the staging server now.');
  });

  it('is a superset of the substring twin when the twin already catches the loss', () => {
    const obs: DeriveLossObservation = {
      pendingBody: 'Shared body\n\nPending keystroke',
      baselineBody: 'Shared body',
      ytextDerivedBody: 'Shared body',
      rebuiltBody: 'Shared body',
    };
    expect(detectDeriveLoss(obs)).toEqual(['Pending keystroke']);
    expect(detectPairedIntakeLoss(obs)).toContain('Pending keystroke');
  });

  it('does not flag an intended removal (the witness leg excludes it)', () => {
    const obs: DeriveLossObservation = {
      pendingBody: 'Line A\n\nLine B',
      baselineBody: 'Line A\n\nLine B',
      ytextDerivedBody: 'Line A',
      rebuiltBody: 'Line A',
    };
    expect(detectPairedIntakeLoss(obs)).toEqual([]);
  });
});

describe('paired-intake floor through the real pipeline (loss ring)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-paired-floor-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const PRE_OP_BODY = '## Guide\n\nDeploy the server now.';
  const PENDING_BODY = '## Guide\n\nDeploy the staging server now.';
  const PENDING_LINE = 'Deploy the staging server now.';
  const REPLACEMENT = '## Guide\n\nRestart the staging cluster later.';

  it('agent-write (replaceRawBody): the line predicate trips on an intra-line stomp the twin misses', async () => {
    const { projectRoot: brainRoot, ring, reporter } = await setupLossReporter(tmpDir);
    const doc = seedDivergedDoc(PRE_OP_BODY, PENDING_BODY);
    const baselineFullMd = doc.getText('source').toString();
    let captured: DeriveLossObservation | undefined;
    doc.transact(() => {
      replaceRawBody(doc, REPLACEMENT, undefined, undefined, {
        report: (obs) => {
          captured = obs;
          reporter('intro', obs, 'agent-1', DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE);
        },
        baselineFullMd,
      });
    });
    doc.destroy();

    expect(captured).toBeDefined();
    const obs = captured as DeriveLossObservation;
    expect(detectDeriveLoss(obs)).toEqual([]);
    expect(detectPairedIntakeLoss(obs)).toContain(PENDING_LINE);

    const trip = await pollForEvent(
      brainRoot,
      ring,
      (e) => e.event === 'detector-trip' && e.site === DERIVE_LOSS_SITE_AGENT_WRITE_INTAKE,
    );
    expect(trip.direction).toBe('b');
    expect(JSON.stringify(trip)).not.toContain(PENDING_LINE);
  });

  it('file-watcher (composeAndWriteRawBody): the line predicate trips on an intra-line stomp', async () => {
    const { projectRoot: brainRoot, ring, reporter } = await setupLossReporter(tmpDir);
    const doc = seedDivergedDoc(PRE_OP_BODY, PENDING_BODY);
    const baselineFullMd = doc.getText('source').toString();
    let captured: DeriveLossObservation | undefined;
    doc.transact(() => {
      composeAndWriteRawBody(doc, REPLACEMENT, 'file-watcher', undefined, undefined, {
        report: (obs) => {
          captured = obs;
          reporter('intro', obs, 'file-system', DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE);
        },
        baselineFullMd,
      });
    });
    doc.destroy();
    const obs = captured as DeriveLossObservation;
    expect(detectDeriveLoss(obs)).toEqual([]);
    expect(detectPairedIntakeLoss(obs)).toContain(PENDING_LINE);

    const _trip = await pollForEvent(
      brainRoot,
      ring,
      (e) => e.event === 'detector-trip' && e.site === DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE,
    );
  });

  it('agent-undo (deriveFragmentFromYtext): the line predicate participates in the floor for every derive caller', async () => {
    const { projectRoot: brainRoot, ring, reporter } = await setupLossReporter(tmpDir);
    const doc = seedDivergedDoc(
      '## Guide\n\nOriginal.',
      '## Guide\n\nOriginal.\n\nPending line here.',
    );
    const baselineFullMd = doc.getText('source').toString();
    let captured: DeriveLossObservation | undefined;
    doc.transact(() => {
      deriveFragmentFromYtext(doc, undefined, {
        report: (obs) => {
          captured = obs;
          reporter('intro', obs, 'agent-1', DERIVE_LOSS_SITE_AGENT_UNDO);
        },
        baselineFullMd,
      });
    });
    doc.destroy();
    const obs = captured as DeriveLossObservation;
    expect(pendingContentLines(obs.pendingBody, obs.ytextDerivedBody, obs.baselineBody)).toContain(
      'Pending line here.',
    );
    expect(detectPairedIntakeLoss(obs)).toContain('Pending line here.');

    const _trip = await pollForEvent(
      brainRoot,
      ring,
      (e) => e.event === 'detector-trip' && e.site === DERIVE_LOSS_SITE_AGENT_UNDO,
    );
  });

  it('a suppress-classified paired write (no detect) never trips, even on an intra-line dirty fragment', async () => {
    const { projectRoot: brainRoot, ring } = await setupLossReporter(tmpDir);
    const doc = seedDivergedDoc(PRE_OP_BODY, PENDING_BODY);
    doc.transact(() => {
      replaceRawBody(doc, REPLACEMENT);
    });
    doc.destroy();
    await new Promise((r) => setTimeout(r, 0));
    await ring.drain();
    let events: RingEvent[] = [];
    try {
      events = parseLossCaptureLines(readFileSync(lossCaptureCurrentPath(brainRoot), 'utf-8'));
    } catch {}
    expect(events.filter((e) => e.event === 'detector-trip')).toEqual([]);
  });
});

describe('the agent-undo checkpoint of a write that changed the page head', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('takes the page head from before the undo, where the pending fragment came from', async () => {
    const observations: DeriveLossObservation[] = [];
    const rig = await createWiredPreDrainRig({
      docName: 'undo-head.md',
      setupOverrides: { preDrainEnabled: false },
      reporter: (_docName, obs) => observations.push(obs),
    });
    try {
      const frontmatter = '---\ntitle: Guide\n---\n';
      rig.agentWrite(`${frontmatter}\n${rig.ytextString()}`, 'replace');
      rig.rig.externalYtextEdit('poke', (yt) => yt.insert(yt.length, '\nTrailing note.\n'));
      rig.rig.echoFragmentEdit(
        rig.ytextString().slice(frontmatter.length + 1),
        WIRED_STALE_LINE,
        WIRED_PENDING_LINE,
        { advanceFreshness: false },
      );
      const pendingBody = rig.serializeFragment();
      observations.length = 0;

      expect(rig.agentUndo('last')).toBe(true);

      expect(rig.ytextString().startsWith('---')).toBe(false);
      expect(observations).toHaveLength(1);
      expect(observations[0]?.pendingBody).toBe(pendingBody);
    } finally {
      await rig.cleanup();
    }
  });
});
