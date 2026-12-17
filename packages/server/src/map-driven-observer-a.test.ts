import {
  MarkdownManager,
  type SerializeCallOptions,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import { getSchema, type JSONContent } from '@tiptap/core';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN } from './agent-sessions.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { getLogger } from './logger.ts';
import type { LossCaptureEventInput } from './loss-capture-model.ts';
import { computeMapDrivenBodySplice } from './map-driven-splice.ts';
import { getMetrics } from './metrics.ts';
import { createOffsetlessLeadManager } from './offsetless-lead.test-helper.ts';
import { createCountingManager } from './parse-counting.test-helper.ts';
import {
  __resetMapDrivenParseErrorWarnForTests,
  __resetMemoComposeFailureWarnForTests,
  OBSERVER_SYNC_ORIGIN,
  setupServerObservers,
} from './server-observers.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

const offsetlessLeadManager = createOffsetlessLeadManager();

function createTestDoc() {
  const doc = new Y.Doc();
  const xmlFragment = doc.getXmlFragment('default');
  const ytext = doc.getText('source');
  return { doc, xmlFragment, ytext };
}

function populateFragment(doc: Y.Doc, xmlFragment: Y.XmlFragment, md: string): void {
  const json = mdManager.parse(md);
  const pmNode = schema.nodeFromJSON(json);
  const meta = { mapping: new Map(), isOMark: new Map() };
  updateYFragment(doc, xmlFragment, pmNode, meta);
}

interface CapturedDelta {
  readonly origin: unknown;
  readonly ops: ReadonlyArray<{ retain?: number; insert?: string | unknown[]; delete?: number }>;
}

function captureYTextDeltas(ytext: Y.Text): CapturedDelta[] {
  const captured: CapturedDelta[] = [];
  const handler = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
    captured.push({ origin: transaction.origin, ops: event.changes.delta });
  };
  ytext.observe(handler);
  return captured;
}

describe('map-driven Observer A — default Path A behavior', () => {
  test('a one-block edit reports block memo reuse in the metrics', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    const raw = 'Alpha.\n\nBeta.\n\nGamma.\n\nDelta.\n';
    populateFragment(doc, xmlFragment, raw);
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
    populateFragment(doc, xmlFragment, raw.replace('Alpha.', 'Alpha edited.'));

    const before = getMetrics();
    populateFragment(
      doc,
      xmlFragment,
      raw.replace('Alpha.', 'Alpha edited.').replace('Gamma.', 'Gamma edited.'),
    );
    const after = getMetrics();

    expect(ytext.toString()).toContain('Gamma edited.');
    expect(
      (after.serializeBlockMemoOutcomes.reused ?? 0) -
        (before.serializeBlockMemoOutcomes.reused ?? 0),
    ).toBe(1);
    expect(after.serializeBlockMemoBlocksReused - before.serializeBlockMemoBlocksReused).toBe(3);
    expect(after.serializeBlockMemoBlocksConverted - before.serializeBlockMemoBlocksConverted).toBe(
      1,
    );

    cleanup();
  });

  test('(a) single-block edit writes only inside the edited block', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, '# Heading\n\nFirst paragraph.\n\nSecond paragraph.\n');
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });

    const before = ytext.toString();
    const deltas = captureYTextDeltas(ytext);

    populateFragment(
      doc,
      xmlFragment,
      '# Heading\n\nFirst paragraph EDITED.\n\nSecond paragraph.\n',
    );

    const observerWrites = deltas.filter((d) => d.origin === OBSERVER_SYNC_ORIGIN);
    expect(observerWrites.length).toBeGreaterThanOrEqual(1);
    const mapDrivenWrite = observerWrites[observerWrites.length - 1];

    expect(mapDrivenWrite.ops).toEqual([
      { retain: before.indexOf('First paragraph') + 'First paragraph'.length },
      { insert: ' EDITED' },
    ]);

    cleanup();
  });

  test('(b) untouched bytes outside the splice are byte-identical pre→post (AC1)', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, '# Heading\n\nFirst.\n\nUntouched bytes here.\n');
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });

    const before = ytext.toString();
    const untouchedSnippet = 'Untouched bytes here.';
    const untouchedStartBefore = before.indexOf(untouchedSnippet);
    expect(untouchedStartBefore).toBeGreaterThanOrEqual(0);
    const tailBefore = before.slice(untouchedStartBefore);

    populateFragment(doc, xmlFragment, '# Heading\n\nEDITED first.\n\nUntouched bytes here.\n');

    const after = ytext.toString();
    const untouchedStartAfter = after.indexOf(untouchedSnippet);
    expect(untouchedStartAfter).toBeGreaterThanOrEqual(0);
    expect(after.slice(untouchedStartAfter)).toBe(tailBefore);

    cleanup();
  });

  test('(c) contiguous multi-block edit produces splice union covering both edited blocks', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, 'first.\n\nsecond.\n\nthird.\n');
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });

    const before = ytext.toString();
    const deltas = captureYTextDeltas(ytext);

    populateFragment(doc, xmlFragment, 'first EDITED.\n\nsecond EDITED.\n\nthird.\n');

    const observerWrites = deltas.filter((d) => d.origin === OBSERVER_SYNC_ORIGIN);
    const mapDrivenWrite = observerWrites[observerWrites.length - 1];

    const leadingRetain = mapDrivenWrite.ops[0]?.retain ?? 0;
    let cursorAfterDeletes = leadingRetain;
    for (const op of mapDrivenWrite.ops.slice(1)) {
      if (op.delete !== undefined) cursorAfterDeletes += op.delete;
    }
    const thirdStart = before.indexOf('third.');
    expect(cursorAfterDeletes).toBeLessThanOrEqual(thirdStart);

    const after = ytext.toString();
    expect(after).toContain('first EDITED.');
    expect(after).toContain('second EDITED.');
    expect(after.slice(after.indexOf('third.'))).toBe(before.slice(thirdStart));

    cleanup();
  });

  test('(d) synthetic-doc name short-circuits to fallback path (no map-driven splice attempted)', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, 'A.\n\nB.\n');
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager,
      schema,
      documentPath: '__system__',
    });

    populateFragment(doc, xmlFragment, 'A EDITED.\n\nB.\n');

    expect(ytext.toString()).toContain('A EDITED.');
    expect(ytext.toString()).toContain('B.');

    cleanup();
  });

  test('(e) edit in paragraph containing ==highlight== degrades to block granularity (documented sub-block limitation)', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, 'Para with ==highlight== inside.\n\nUntouched after.\n');
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });

    const before = ytext.toString();
    const untouchedSnippet = 'Untouched after.';
    const tailBefore = before.slice(before.indexOf(untouchedSnippet));

    populateFragment(
      doc,
      xmlFragment,
      'Para with ==highlight== inside EDITED.\n\nUntouched after.\n',
    );

    const after = ytext.toString();
    const untouchedStartAfter = after.indexOf(untouchedSnippet);
    expect(untouchedStartAfter).toBeGreaterThanOrEqual(0);
    expect(after.slice(untouchedStartAfter)).toBe(tailBefore);

    cleanup();
  });

  test('(f) map-driven splice is the default — active with no env configuration', () => {
    expect(process.env.OK_MAP_DRIVEN_OBSERVER_A).toBeUndefined();

    const raw = '# Notes\n\n| a | b |\n| - | - |\n| 1 | 2\n';
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
    doc.transact(() => {
      composeAndWriteRawBody(doc, raw, 'agent');
    }, AGENT_WRITE_ORIGIN);
    expect(ytext.toString()).toBe(raw);

    populateFragment(doc, xmlFragment, raw.replace('# Notes', '# Notes EDITED'));

    expect(ytext.toString()).toContain('# Notes EDITED');
    expect(ytext.toString()).toContain('| 1 | 2\n');

    cleanup();
  });

  test('(g) fallback: an offset-less block falls back to applyIncrementalDiff and still converges', () => {
    const { doc, xmlFragment, ytext } = createTestDoc();
    populateFragment(doc, xmlFragment, 'Note.\n\nOriginal.\n');
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: offsetlessLeadManager,
      schema,
    });

    const before = getMetrics();
    populateFragment(doc, xmlFragment, 'Note.\n\nOriginal.\n\nAdded.\n');
    const after = getMetrics();

    expect(
      (after.mapDrivenSpliceFallback['missing-position'] ?? 0) -
        (before.mapDrivenSpliceFallback['missing-position'] ?? 0),
    ).toBe(1);
    expect(ytext.toString()).toContain('Original.');
    expect(ytext.toString()).toContain('Added.');

    cleanup();
  });

  describe('dash-count tripwire — concurrent source-form table edits are detected + spliced, never silently dropped', () => {
    const narrowDashBody = 'before\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nafter\n';
    const wideDashBody = 'before\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nafter\n';

    test('computeMapDrivenBodySplice detects a dash-count-only change and emits the splice', () => {
      const splice = computeMapDrivenBodySplice(
        narrowDashBody,
        mdManager.parse(wideDashBody),
        mdManager,
      );

      expect(splice).not.toBeNull();
      if (!splice) throw new Error('unreachable');
      const applied =
        narrowDashBody.slice(0, splice.spliceStart) +
        splice.newSlice +
        narrowDashBody.slice(splice.spliceEnd);
      expect(applied).toBe(wideDashBody);
    });

    test('Observer A applies a dash-count-only fragment change to Y.Text (detected + spliced, blocks outside untouched)', () => {
      const { doc, xmlFragment, ytext } = createTestDoc();
      populateFragment(doc, xmlFragment, narrowDashBody);
      const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
      expect(ytext.toString()).toBe(narrowDashBody);

      populateFragment(doc, xmlFragment, wideDashBody);

      expect(ytext.toString()).toBe(wideDashBody);

      cleanup();
    });
  });

  describe('splice-path observability — applied vs fallback(reason) counters', () => {
    function fallbackTotal(m: ReturnType<typeof getMetrics>): number {
      return Object.values(m.mapDrivenSpliceFallback).reduce((a, b) => a + (b ?? 0), 0);
    }

    test('a successful map-driven splice increments mapDrivenSpliceApplied (no fallback)', () => {
      const raw = '# Heading\n\nFirst.\n\nSecond.\n';
      const { doc, xmlFragment, ytext } = createTestDoc();
      const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
      doc.transact(() => {
        composeAndWriteRawBody(doc, raw, 'agent');
      }, AGENT_WRITE_ORIGIN);
      expect(ytext.toString()).toBe(raw);

      const before = getMetrics();
      populateFragment(doc, xmlFragment, raw.replace('First.', 'First EDITED.'));
      const after = getMetrics();

      expect(after.mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(1);
      expect(fallbackTotal(after) - fallbackTotal(before)).toBe(0);

      cleanup();
    });

    test('a synthetic-doc drain increments fallback reason synthetic-doc, not applied', () => {
      const raw = 'A.\n\nB.\n';
      const { doc, xmlFragment, ytext } = createTestDoc();
      const cleanup = setupServerObservers({
        doc,
        xmlFragment,
        ytext,
        mdManager,
        schema,
        documentPath: '__system__',
      });
      doc.transact(() => {
        composeAndWriteRawBody(doc, raw, 'agent');
      }, AGENT_WRITE_ORIGIN);

      const before = getMetrics();
      populateFragment(doc, xmlFragment, 'A EDITED.\n\nB.\n');
      const after = getMetrics();

      expect(
        (after.mapDrivenSpliceFallback['synthetic-doc'] ?? 0) -
          (before.mapDrivenSpliceFallback['synthetic-doc'] ?? 0),
      ).toBe(1);
      expect(after.mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(0);

      cleanup();
    });

    test('an offset-less block drain increments fallback reason missing-position', () => {
      const raw = 'Note.\n\nOriginal.\n';
      const { doc, xmlFragment, ytext } = createTestDoc();
      const cleanup = setupServerObservers({
        doc,
        xmlFragment,
        ytext,
        mdManager: offsetlessLeadManager,
        schema,
      });
      doc.transact(() => {
        composeAndWriteRawBody(doc, raw, 'agent');
      }, AGENT_WRITE_ORIGIN);

      const before = getMetrics();
      populateFragment(doc, xmlFragment, 'Note.\n\nOriginal.\n\nAdded.\n');
      const after = getMetrics();

      expect(
        (after.mapDrivenSpliceFallback['missing-position'] ?? 0) -
          (before.mapDrivenSpliceFallback['missing-position'] ?? 0),
      ).toBe(1);
      expect(after.mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(0);

      cleanup();
    });

    test('a parse/serialize throw inside the splice reports parse-error instead of vanishing', () => {
      const throwingManager = {
        parseToEditorMdast: () => {
          throw new Error('synthetic parser regression');
        },
        serialize: () => '',
      } as unknown as MarkdownManager;
      const reasons: string[] = [];

      const splice = computeMapDrivenBodySplice('A.\n', mdManager.parse('A.\n'), throwingManager, {
        onFallback: (reason) => {
          reasons.push(reason);
        },
      });

      expect(splice).toBeNull();
      expect(reasons).toEqual(['parse-error']);
    });

    test('a sustained parse-error fallback warns once with the error message, then stays counter-only', () => {
      const raw = '# Heading\n\nFirst.\n\nSecond.\n';
      const { doc, xmlFragment, ytext } = createTestDoc();
      const throwingManager = new Proxy(mdManager, {
        get(target, prop) {
          if (prop === 'parseToEditorMdast') {
            return () => {
              throw new Error('synthetic parser regression');
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      __resetMapDrivenParseErrorWarnForTests();
      const warnSpy = vi.spyOn(getLogger('server-observers'), 'warn');
      const cleanup = setupServerObservers({
        doc,
        xmlFragment,
        ytext,
        mdManager: throwingManager,
        schema,
      });
      doc.transact(() => {
        composeAndWriteRawBody(doc, raw, 'agent');
      }, AGENT_WRITE_ORIGIN);

      const before = getMetrics();
      populateFragment(doc, xmlFragment, raw.replace('First.', 'First EDITED.'));
      populateFragment(doc, xmlFragment, raw.replace('First.', 'First EDITED TWICE.'));
      const after = getMetrics();

      expect(ytext.toString()).toContain('First EDITED TWICE.');
      expect(
        (after.mapDrivenSpliceFallback['parse-error'] ?? 0) -
          (before.mapDrivenSpliceFallback['parse-error'] ?? 0),
      ).toBeGreaterThanOrEqual(2);
      const spliceWarns = warnSpy.mock.calls.filter((args) =>
        String(args[1]).includes('Map-driven splice'),
      );
      expect(spliceWarns).toHaveLength(1);
      expect((spliceWarns[0]?.[0] as { err?: Error } | undefined)?.err?.message).toBe(
        'synthetic parser regression',
      );

      warnSpy.mockRestore();
      cleanup();
    });

    test('a memo composition failure warns once with the error, then stays counter-only', () => {
      const raw = '# Heading\n\npreserved   \n\nFirst.\n\nSecond.\n\nThird.\n';
      const { doc, xmlFragment, ytext } = createTestDoc();
      const uncloneableManager = new Proxy(mdManager, {
        get(target, prop) {
          if (prop === 'parseToEditorMdast') {
            return (markdown: string) => {
              const tree = target.parseToEditorMdast(markdown);
              for (const child of tree.children) {
                (child as { data?: Record<string, unknown> }).data = {
                  uncloneable: () => undefined,
                };
              }
              return tree;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      __resetMemoComposeFailureWarnForTests();
      const warnSpy = vi.spyOn(getLogger('server-observers'), 'warn');
      const cleanup = setupServerObservers({
        doc,
        xmlFragment,
        ytext,
        mdManager: uncloneableManager,
        schema,
      });
      doc.transact(() => {
        composeAndWriteRawBody(doc, raw, 'agent');
      }, AGENT_WRITE_ORIGIN);

      const before = getMetrics();
      populateFragment(doc, xmlFragment, raw.replace('First.', 'First EDITED.'));
      populateFragment(doc, xmlFragment, raw.replace('First.', 'First EDITED TWICE.'));
      const after = getMetrics();

      expect(ytext.toString()).toContain('First EDITED TWICE.');
      expect(
        (after.mapDrivenSpliceMemoSkips['compose-failed'] ?? 0) -
          (before.mapDrivenSpliceMemoSkips['compose-failed'] ?? 0),
      ).toBeGreaterThanOrEqual(2);
      const memoWarns = warnSpy.mock.calls.filter((args) =>
        String(args[1]).includes('Spliced-body memo composition threw'),
      );
      expect(memoWarns).toHaveLength(1);
      const memoWarn = memoWarns[0]?.[0] as { err?: Error } | undefined;
      expect(memoWarn?.err?.name).toBe('DataCloneError');

      warnSpy.mockRestore();
      cleanup();
    });

    test('an offset-less block reports missing-position through the pure computer', () => {
      const reasons: string[] = [];
      const splice = computeMapDrivenBodySplice(
        'Note.\n',
        mdManager.parse('Note.\n\nX.\n'),
        offsetlessLeadManager,
        {
          onFallback: (reason) => {
            reasons.push(reason);
          },
        },
      );

      expect(splice).toBeNull();
      expect(reasons).toEqual(['missing-position']);
    });
  });
});

describe('typing-burst parse economy (PRD-8273)', () => {
  function typeChar(doc: Y.Doc, xmlFragment: Y.XmlFragment, ch: string): void {
    doc.transact(() => {
      let node: Y.XmlElement | Y.XmlText | Y.XmlHook | undefined = xmlFragment.get(
        xmlFragment.length - 1,
      );
      while (node instanceof Y.XmlElement && node.length > 0) {
        node = node.get(node.length - 1);
      }
      if (!(node instanceof Y.XmlText)) throw new Error('no text node to type into');
      node.insert(node.length, ch);
    });
  }

  test('consecutive keystroke drains parse each body once, not once per drain', () => {
    const { manager: counted, parses } = createCountingManager();
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: counted,
      schema,
    });

    doc.transact(() => {
      const pmNode = schema.nodeFromJSON(counted.parse('# H\n\nalpha\n'));
      updateYFragment(doc, xmlFragment, pmNode, { mapping: new Map(), isOMark: new Map() });
    });

    const before = parses();
    for (const ch of 'XYZ') typeChar(doc, xmlFragment, ch);
    const burstParses = parses() - before;

    expect(ytext.toString()).toContain('alphaXYZ');

    expect(burstParses).toBe(3);

    cleanup();
  });

  test('a keystroke drain serializes the fragment JSON once, not once per consumer', () => {
    const { manager: counted, serializes } = createCountingManager();
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: counted,
      schema,
    });

    doc.transact(() => {
      const pmNode = schema.nodeFromJSON(counted.parse('# H\n\nalpha\n'));
      updateYFragment(doc, xmlFragment, pmNode, { mapping: new Map(), isOMark: new Map() });
    });

    const before = serializes();
    for (const ch of 'XYZ') typeChar(doc, xmlFragment, ch);

    expect(ytext.toString()).toContain('alphaXYZ');
    expect(serializes() - before).toBe(3);

    cleanup();
  });

  test('a drain inside the freshness window serializes for itself instead of reusing the suppressed body', () => {
    const real = new MarkdownManager({
      extensions: sharedExtensions,
      deriveStructuralFreshness: true,
    });
    const serializeOpts: Array<SerializeCallOptions | undefined> = [];
    const recording = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'serialize') {
          return (json: JSONContent, opts?: SerializeCallOptions) => {
            serializeOpts.push(opts);
            return target.serialize(json, opts);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: recording,
      schema,
      documentPath: 'freshness-window',
    });

    doc.transact(() => {
      const pmNode = schema.nodeFromJSON(real.parse('# H\n\nalpha\n\nbeta\n'));
      updateYFragment(doc, xmlFragment, pmNode, { mapping: new Map(), isOMark: new Map() });
    });

    doc.transact(() => {
      ytext.insert(ytext.length, 'Source tail.\n');
    });

    const before = serializeOpts.length;
    typeChar(doc, xmlFragment, 'X');
    const drainCalls = serializeOpts.slice(before);

    expect(drainCalls.some((o) => o?.skipFreshnessDerive === true)).toBe(true);
    expect(drainCalls.some((o) => o?.skipFreshnessDerive !== true)).toBe(true);
    expect(ytext.toString()).toContain('X');

    cleanup();
  });
});

interface ObserverWrite {
  inserted: string;
  deleted: number;
  updateBytes: number;
}

function recordObserverWrite(doc: Y.Doc, ytext: Y.Text, act: () => void): ObserverWrite {
  const write: ObserverWrite = { inserted: '', deleted: 0, updateBytes: 0 };
  const onText = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
    if (transaction.origin !== OBSERVER_SYNC_ORIGIN) return;
    for (const op of event.changes.delta) {
      if (typeof op.insert === 'string') write.inserted += op.insert;
      if (op.delete) write.deleted += op.delete;
    }
  };
  const onUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === OBSERVER_SYNC_ORIGIN) write.updateBytes += update.byteLength;
  };
  ytext.observe(onText);
  doc.on('update', onUpdate);
  try {
    act();
  } finally {
    ytext.unobserve(onText);
    doc.off('update', onUpdate);
  }
  return write;
}

describe('Observer A writes only the characters a WYSIWYG edit changed', () => {
  const words = Array.from({ length: 3000 }, (_, i) => `word${i}`).join(' ');
  const typed = words.replace('word1500', 'Zword1500');

  function observed(seed: string, manager: MarkdownManager = mdManager) {
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: manager,
      schema,
    });
    doc.transact(() => {
      composeAndWriteRawBody(doc, seed, 'agent');
    }, AGENT_WRITE_ORIGIN);
    expect(ytext.toString()).toBe(seed);
    return { doc, xmlFragment, ytext, cleanup };
  }

  test('a one-character insertion in a long paragraph writes only that character', () => {
    const seed = `# Title\n\n${words}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const before = getMetrics();

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, seed.replace(words, typed)),
    );

    expect(getMetrics().mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(1);
    expect(write).toMatchObject({ inserted: 'Z', deleted: 0 });
    expect(write.updateBytes).toBeLessThan(64);
    expect(ytext.toString()).toBe(seed.replace(words, typed));
    cleanup();
  });

  test('a keystroke in a document with comment blocks lands through the map-driven splice', () => {
    const seed = `%%\n\nhidden\n\n%%\n\n# Title\n\n${words}\n\n<!-- note -->\n\n%% aside %%\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const before = getMetrics();

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, seed.replace(words, typed)),
    );

    const after = getMetrics();
    expect(after.mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(1);
    expect(
      (after.mapDrivenSpliceFallback['missing-position'] ?? 0) -
        (before.mapDrivenSpliceFallback['missing-position'] ?? 0),
    ).toBe(0);
    expect(write).toMatchObject({ inserted: 'Z', deleted: 0 });
    expect(ytext.toString()).toBe(seed.replace(words, typed));
    cleanup();
  });

  test('a keystroke keeps the extra blank lines around comment blocks', () => {
    const seed =
      'Intro.\n\n\n\n%%\n\nhidden\n\n%%\n\n\n\nBody.\n\n\n\n<!-- note -->\n\n\n\nTail.\n';
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);

    populateFragment(doc, xmlFragment, seed.replace('Tail.', 'Tail edited.'));

    expect(ytext.toString()).toBe(seed.replace('Tail.', 'Tail edited.'));
    cleanup();
  });

  test('a one-character deletion in a long paragraph deletes only that character', () => {
    const seed = `# Title\n\n${typed}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, seed.replace(typed, words)),
    );

    expect(write).toMatchObject({ inserted: '', deleted: 1 });
    expect(write.updateBytes).toBeLessThan(64);
    expect(ytext.toString()).toBe(seed.replace(typed, words));
    cleanup();
  });

  test('the incremental-diff fallback writes only the typed character too', () => {
    const seed = `Note.\n\n# Title\n\n${words}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed, offsetlessLeadManager);
    const before = getMetrics();

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, seed.replace(words, typed)),
    );

    const after = getMetrics();
    expect(
      (after.mapDrivenSpliceFallback['missing-position'] ?? 0) -
        (before.mapDrivenSpliceFallback['missing-position'] ?? 0),
    ).toBe(1);
    expect(after.mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(0);
    expect(write).toMatchObject({ inserted: 'Z', deleted: 0 });
    expect(write.updateBytes).toBeLessThan(64);
    expect(ytext.toString()).toBe(seed.replace(words, typed));
    cleanup();
  });

  test.each([
    ['a shared high surrogate', '\u{1F603}'],
    ['a shared low surrogate', '\u{1F200}'],
  ])('replacing an emoji that keeps %s never splits its surrogate pair', (_shared, replacement) => {
    const withEmoji = words.replace('word1500', '\u{1F600}word1500');
    const seed = `# Title\n\n${withEmoji}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const next = seed.replace('\u{1F600}', replacement);

    const write = recordObserverWrite(doc, ytext, () => populateFragment(doc, xmlFragment, next));

    expect(write).toMatchObject({ inserted: replacement, deleted: 2 });
    expect(ytext.toString()).toBe(next);
    cleanup();
  });

  test('typing at the start of a paragraph rewrites the paragraph block', () => {
    const seed = `# Title\n\n${words}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, seed.replace(words, `X${words}`)),
    );

    expect(write).toMatchObject({
      inserted: `\n\nX${words}\n\n`,
      deleted: words.length + 4,
    });
    expect(ytext.toString()).toBe(seed.replace(words, `X${words}`));
    cleanup();
  });

  test('typing at the very start of the document rewrites the first block', () => {
    const seed = `${words}\n\nTail paragraph.\n`;
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);

    const write = recordObserverWrite(doc, ytext, () =>
      populateFragment(doc, xmlFragment, `X${seed}`),
    );

    expect(write.inserted).toContain(`X${words}`);
    expect(ytext.toString()).toBe(`X${seed}`);
    cleanup();
  });

  test('deleting across a paragraph break rewrites the joined blocks', () => {
    const seed = '# Title\n\nFirst half.\n\nXSecond half.\n\nTail paragraph.\n';
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const next = '# Title\n\nFirst half.Second half.\n\nTail paragraph.\n';

    const write = recordObserverWrite(doc, ytext, () => populateFragment(doc, xmlFragment, next));

    expect(write.inserted).toContain('First half.Second half.');
    expect(ytext.toString()).toBe(next);
    cleanup();
  });

  test('joining two paragraphs rewrites the joined blocks', () => {
    const seed = '# Title\n\nFirst half.\n\nSecond half.\n\nTail paragraph.\n';
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const next = '# Title\n\nFirst half.Second half.\n\nTail paragraph.\n';

    const write = recordObserverWrite(doc, ytext, () => populateFragment(doc, xmlFragment, next));

    expect(write.inserted).toContain('First half.Second half.');
    expect(ytext.toString()).toBe(next);
    cleanup();
  });
});

describe('the incremental-diff fallback writes the edited fragment when lines repeat', () => {
  function observed(seed: string, manager: MarkdownManager = mdManager) {
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager: manager,
      schema,
    });
    doc.transact(() => {
      composeAndWriteRawBody(doc, seed, 'agent');
    }, AGENT_WRITE_ORIGIN);
    expect(ytext.toString()).toBe(seed);
    return { doc, xmlFragment, ytext, cleanup };
  }

  function fragmentMarkdown(xmlFragment: Y.XmlFragment): string {
    return mdManager.serialize(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON());
  }

  test('a block moved below two blocks that end with its text lands once, in a document with an offset-less block', () => {
    const seed = 'Note.\n\ndone\n\nundone\n\nundone\n';
    const next = 'Note.\n\nundone\n\nundone\n\ndone\n';
    const { doc, xmlFragment, ytext, cleanup } = observed(seed, offsetlessLeadManager);
    const before = getMetrics();

    populateFragment(doc, xmlFragment, next);

    const after = getMetrics();
    expect(
      (after.mapDrivenSpliceFallback['missing-position'] ?? 0) -
        (before.mapDrivenSpliceFallback['missing-position'] ?? 0),
    ).toBe(1);
    expect(ytext.toString()).toBe(next);
    expect(fragmentMarkdown(xmlFragment)).toBe(next);
    cleanup();
  });

  test('one drain that deletes the trailing line break along with other edits reaches Y.Text', () => {
    const seed = 'Draft\n\nFinal\n\nDraft\n\n';
    const next = 'Final\n\nFinal\n';
    const { doc, xmlFragment, ytext, cleanup } = observed(seed);
    const before = getMetrics();

    const write = recordObserverWrite(doc, ytext, () => populateFragment(doc, xmlFragment, next));

    expect(getMetrics().mapDrivenSpliceApplied - before.mapDrivenSpliceApplied).toBe(0);
    expect(write).toMatchObject({ inserted: 'Final\n', deleted: 14 });
    expect(ytext.toString()).toBe(next);
    expect(fragmentMarkdown(xmlFragment)).toBe(next);
    cleanup();
  });
});

describe('the in-sync residual merge lands the map-driven splice', () => {
  test('deleting an empty item from an indented list keeps the untouched item bytes', () => {
    const seed = 'x\n\n  -\n  - [a](b)\n\nWrapped\n';
    const { doc, xmlFragment, ytext } = createTestDoc();
    const cleanup = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
    doc.transact(() => {
      composeAndWriteRawBody(doc, seed, 'agent');
    }, AGENT_WRITE_ORIGIN);
    expect(ytext.toString()).toBe(seed);
    const blocks = xmlFragment.toArray() as Y.XmlElement[];
    const tail = blocks[blocks.length - 1]?.get(0);
    if (!(tail instanceof Y.XmlText)) throw new Error('Expected the tail paragraph text');
    doc.transact(() => tail.insert(tail.length, '!'), 'alice');
    expect(ytext.toString()).toBe('x\n\n  -\n  - [a](b)\n\nWrapped!\n');
    const list = blocks.find((block) => block.nodeName === 'list');
    if (!list) throw new Error('Expected the indented list');
    expect(list.length).toBe(2);
    const before = getMetrics();

    doc.transact(() => list.delete(0, 1), 'alice');

    const after = getMetrics();
    expect(ytext.toString()).toBe('x\n\n  - [a](b)\n\nWrapped!\n');
    expect(after.observerAResidualMergeRuns - before.observerAResidualMergeRuns).toBe(1);
    expect(
      after.observerAResidualMergeSpliceLanded - before.observerAResidualMergeSpliceLanded,
    ).toBe(1);
    expect(after.observerAResidualMergeSpliceUnavailable).toEqual(
      before.observerAResidualMergeSpliceUnavailable,
    );
    cleanup();
  });
});

test.for([
  { name: 'lands without a page limit', refused: false },
  { name: 'is not counted as applied when refused', refused: true },
])('a residual splice $name', ({ refused }, { onTestFinished }) => {
  const seed = 'x\n\n  -\n  - [a](b)\n\nWrapped\n';
  const { doc, xmlFragment, ytext } = createTestDoc();
  onTestFinished(() => doc.destroy());
  const losses: LossCaptureEventInput[] = [];
  const cleanup = setupServerObservers({
    doc,
    xmlFragment,
    ytext,
    mdManager,
    schema,
    ...(refused && { maxMergedSourceBytes: seed.length + 1 }),
    lossRing: {
      record: async (event) => {
        losses.push(event);
      },
    },
  });
  onTestFinished(cleanup);
  doc.transact(() => {
    composeAndWriteRawBody(doc, seed, 'agent');
  }, AGENT_WRITE_ORIGIN);
  const tail = xmlFragment.get(xmlFragment.length - 1);
  if (!(tail instanceof Y.XmlElement)) throw new Error('missing paragraph');
  const text = tail.get(0);
  if (!(text instanceof Y.XmlText)) throw new Error('missing text');
  doc.transact(() => text.insert(text.length, '!'), 'alice');
  const current = seed.replace('Wrapped', 'Wrapped!');
  expect(ytext.toString()).toBe(current);
  const list = xmlFragment.get(1);
  if (!(list instanceof Y.XmlElement)) throw new Error('missing list');
  const before = getMetrics();
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('OK_RETHROW_BRIDGE_LOSS', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  doc.transact(() => {
    list.delete(0, 1);
    text.insert(text.length, ' An extra sentence.');
  }, 'alice');
  const after = getMetrics();
  const landed =
    after.observerAResidualMergeSpliceLanded - before.observerAResidualMergeSpliceLanded;
  const pageRefusals = losses.filter((loss) => loss.which === 'page-limit');
  if (refused) {
    expect(pageRefusals).toHaveLength(1);
    expect(ytext.toString()).toBe(current);
    expect(after.mapDrivenSpliceApplied).toBe(before.mapDrivenSpliceApplied);
    expect(landed).toBe(0);
  } else {
    expect(pageRefusals).toHaveLength(0);
    expect(ytext.toString()).not.toBe(current);
    expect(landed).toBe(1);
  }
});

test('repeated page refusals leave source edits live in the editor', ({ onTestFinished }) => {
  const seed = 'x\n\n  -\n  - [a](b)\n\nWrapped\n';
  const { doc, xmlFragment, ytext } = createTestDoc();
  onTestFinished(() => doc.destroy());
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('OK_RETHROW_BRIDGE_LOSS', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const losses: LossCaptureEventInput[] = [];
  const cleanup = setupServerObservers({
    doc,
    xmlFragment,
    ytext,
    mdManager,
    schema,
    maxMergedSourceBytes: seed.length + 1,
    lossRing: {
      record: async (event) => {
        losses.push(event);
      },
    },
  });
  onTestFinished(cleanup);
  doc.transact(() => {
    composeAndWriteRawBody(doc, seed, 'agent');
  }, AGENT_WRITE_ORIGIN);
  const current = seed.replace('Wrapped', 'Wrapped!');
  populateFragment(doc, xmlFragment, current);
  expect(ytext.toString()).toBe(current);
  for (let i = 0; i < 10; i++) {
    populateFragment(doc, xmlFragment, current.replace('Wrapped!', 'Wrapped! More text.'));
    expect(ytext.toString()).toBe(current);
  }
  expect(losses.filter((loss) => loss.which === 'page-limit')).toHaveLength(10);
  expect.soft(losses.filter((loss) => loss.event === 'backstop-trip')).toHaveLength(0);
  ytext.delete(current.indexOf('!'), 1);
  expect(ytext.toString()).toBe(seed);
  expect(
    yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).eq(
      schema.nodeFromJSON(mdManager.parse(seed)),
    ),
  ).toBe(true);
});
