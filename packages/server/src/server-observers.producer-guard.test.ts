import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  ProducerGuardViolationError,
  type SetupServerObserversOpts,
  setupServerObservers,
} from './server-observers.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

const LOSS_SENTINEL = 'ZZLOSSZZ';

const PRODUCER_GUARD_COOLDOWN_MS = 5_000;

const DANGER_TABLE_MD = `| Col |\n| --- |\n| ${LOSS_SENTINEL} keep |\n`;
const LEGAL_TABLE_MD = `| Col |\n| --- |\n| keep only |\n`;
const PLAIN_MD = `${LOSS_SENTINEL} plain paragraph\n`;

function createDoc() {
  const doc = new Y.Doc();
  return { doc, xmlFragment: doc.getXmlFragment('default'), ytext: doc.getText('source') };
}

function seedFragmentJson(doc: Y.Doc, xmlFragment: Y.XmlFragment, json: unknown): void {
  const pmNode = schema.nodeFromJSON(json);
  doc.transact(() => {
    updateYFragment(doc, xmlFragment, pmNode, { mapping: new Map(), isOMark: new Map() });
  }, null);
}

function seedFragment(doc: Y.Doc, xmlFragment: Y.XmlFragment, md: string): void {
  seedFragmentJson(doc, xmlFragment, mdManager.parse(md));
}

const CONTAINER_WITH_FALLBACK_CHILD = {
  type: 'doc',
  content: [
    {
      type: 'jsxComponent',
      attrs: {
        componentName: 'Callout',
        kind: 'element',
        attributes: [],
        sourceRaw: '<Callout>\n\n<Step>\n\n**bold** step\n\n</Step>\n\n</Callout>',
        sourceDirty: true,
        props: { type: 'info' },
      },
      content: [
        {
          type: 'rawMdxFallback',
          attrs: { reason: 'Unregistered component: Step' },
          content: [{ type: 'text', text: '<Step>\n\n**bold** step\n\n</Step>' }],
        },
      ],
    },
  ],
};

function makeContentLosingManager(dropText: string): MarkdownManager {
  return new Proxy(mdManager, {
    get(target, prop, receiver) {
      if (prop === 'serialize') {
        return (json: Parameters<MarkdownManager['serialize']>[0]) =>
          target.serialize(json).split(dropText).join('');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function makeContainerShatteringManager(): MarkdownManager {
  return new Proxy(mdManager, {
    get(target, prop, receiver) {
      if (prop === 'serialize') {
        return (json: Parameters<MarkdownManager['serialize']>[0]) =>
          target
            .serialize(json)
            .split('\n')
            .filter((line) => !/^\s*<\/?Callout/.test(line))
            .join('\n');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function baseOpts(
  o: { doc: Y.Doc; xmlFragment: Y.XmlFragment; ytext: Y.Text } & Partial<SetupServerObserversOpts>,
): SetupServerObserversOpts {
  const { doc, xmlFragment, ytext, ...rest } = o;
  return { doc, xmlFragment, ytext, mdManager, schema, ...rest };
}

function fragmentJsonString(xmlFragment: Y.XmlFragment): string {
  return JSON.stringify(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON());
}

describe('Producer guard (FR6) — dev/test posture throws (M2)', () => {
  test('content-losing serialize on a danger-space doc throws ProducerGuardViolationError at the drain', () => {
    const { doc, xmlFragment, ytext } = createDoc();
    const losing = makeContentLosingManager(LOSS_SENTINEL);
    const cleanup = setupServerObservers(
      baseOpts({ doc, xmlFragment, ytext, mdManager: losing, documentPath: 'loss.md' }),
    );
    try {
      let thrown: unknown;
      try {
        seedFragment(doc, xmlFragment, DANGER_TABLE_MD);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(ProducerGuardViolationError);
      expect((thrown as ProducerGuardViolationError).info.reason).toBe('content-loss');
    } finally {
      cleanup();
    }
  });

  test('faithful serialize on the same danger space does NOT fire (non-vacuity control)', () => {
    const { doc, xmlFragment, ytext } = createDoc();
    const cleanup = setupServerObservers(
      baseOpts({ doc, xmlFragment, ytext, documentPath: 'legal.md' }),
    );
    try {
      expect(() => seedFragment(doc, xmlFragment, LEGAL_TABLE_MD)).not.toThrow();
    } finally {
      cleanup();
    }
  });

  test('danger-space gate: a content-losing serialize on a plain doc is skipped (no fire)', () => {
    const { doc, xmlFragment, ytext } = createDoc();
    const losing = makeContentLosingManager(LOSS_SENTINEL);
    const cleanup = setupServerObservers(
      baseOpts({ doc, xmlFragment, ytext, mdManager: losing, documentPath: 'plain.md' }),
    );
    try {
      expect(() => seedFragment(doc, xmlFragment, PLAIN_MD)).not.toThrow();
    } finally {
      cleanup();
    }
  });

  test('a faithful serialize of a container holding a rawMdxFallback does NOT fire', () => {
    const { doc, xmlFragment, ytext } = createDoc();
    const cleanup = setupServerObservers(
      baseOpts({ doc, xmlFragment, ytext, documentPath: 'fallback.md' }),
    );
    try {
      expect(() => seedFragmentJson(doc, xmlFragment, CONTAINER_WITH_FALLBACK_CHILD)).not.toThrow();
    } finally {
      cleanup();
    }
  });

  test('a container-shatter (text preserved, container gone) does NOT fire — silent on shatter', () => {
    const { doc, xmlFragment, ytext } = createDoc();
    const shattering = makeContainerShatteringManager();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cleanup = setupServerObservers(
      baseOpts({ doc, xmlFragment, ytext, mdManager: shattering, documentPath: 'shatter.md' }),
    );
    try {
      expect(() =>
        seedFragment(doc, xmlFragment, '<Callout type="info">\n\nkeep this text\n\n</Callout>\n'),
      ).not.toThrow();
      const fired = warn.mock.calls
        .map((call) => String(call[0]))
        .some((line) => line.includes('producer-guard-violation'));
      expect(fired).toBe(false);
    } finally {
      warn.mockRestore();
      cleanup();
    }
  });
});

describe('Producer guard (FR6) — packaged posture logs, never throws/corrects (QA-010)', () => {
  const SAVED_ENV = ['NODE_ENV', 'OK_RETHROW_BRIDGE_LOSS'] as const;
  let savedEnv: Partial<Record<(typeof SAVED_ENV)[number], string | undefined>>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of SAVED_ENV) savedEnv[key] = process.env[key];
    process.env.NODE_ENV = 'production';
    delete process.env.OK_RETHROW_BRIDGE_LOSS;
  });

  afterEach(() => {
    for (const key of SAVED_ENV) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('detects content-loss without throwing: structured log, no corrective write', () => {
    const { doc, xmlFragment, ytext } = createDoc();
    const losing = makeContentLosingManager(LOSS_SENTINEL);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cleanup = setupServerObservers(
      baseOpts({ doc, xmlFragment, ytext, mdManager: losing, documentPath: 'loss.md' }),
    );
    try {
      expect(() => seedFragment(doc, xmlFragment, DANGER_TABLE_MD)).not.toThrow();

      const event = warn.mock.calls
        .map((call) => String(call[0]))
        .find((line) => line.includes('producer-guard-violation'));
      expect(event).toBeDefined();
      expect(event as string).not.toContain(LOSS_SENTINEL);
      const parsed = JSON.parse(event as string);
      expect(parsed).toMatchObject({
        event: 'producer-guard-violation',
        docName: 'loss.md',
        reason: 'content-loss',
      });
      expect(typeof parsed.construct).toBe('string');
      expect(parsed.construct.length).toBeGreaterThan(0);
      expect(parsed.construct).not.toContain(LOSS_SENTINEL);

      expect(fragmentJsonString(xmlFragment)).toContain(LOSS_SENTINEL);
      expect(ytext.toString()).not.toContain(LOSS_SENTINEL);
    } finally {
      warn.mockRestore();
      cleanup();
    }
  });

  test('a container holding a rawMdxFallback logs nothing', () => {
    const { doc, xmlFragment, ytext } = createDoc();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cleanup = setupServerObservers(
      baseOpts({ doc, xmlFragment, ytext, documentPath: 'fallback.md' }),
    );
    try {
      expect(() => seedFragmentJson(doc, xmlFragment, CONTAINER_WITH_FALLBACK_CHILD)).not.toThrow();
      const fired = warn.mock.calls
        .map((call) => String(call[0]))
        .some((line) => line.includes('producer-guard-violation'));
      expect(fired).toBe(false);
    } finally {
      warn.mockRestore();
      cleanup();
    }
  });

  test('two distinct losses in the cooldown: one log suppressed, next emit carries the suppressed count', () => {
    const { doc, xmlFragment, ytext } = createDoc();
    const losing = makeContentLosingManager(LOSS_SENTINEL);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const cleanup = setupServerObservers(
      baseOpts({ doc, xmlFragment, ytext, mdManager: losing, documentPath: 'throttle.md' }),
    );
    const violations = (): Array<{ suppressedSincePrevious: number }> =>
      warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('producer-guard-violation'))
        .map((line) => JSON.parse(line));
    const cell = (keep: string): string => `| Col |\n| --- |\n| ${LOSS_SENTINEL} ${keep} |\n`;
    try {
      seedFragment(doc, xmlFragment, cell('keepA'));
      seedFragment(doc, xmlFragment, cell('keepB'));
      expect(violations()).toHaveLength(1);
      expect(violations()[0]?.suppressedSincePrevious).toBe(0);

      clock += PRODUCER_GUARD_COOLDOWN_MS + 1;
      seedFragment(doc, xmlFragment, cell('keepC'));
      const v = violations();
      expect(v).toHaveLength(2);
      expect(v[1]?.suppressedSincePrevious).toBe(1);
    } finally {
      nowSpy.mockRestore();
      warn.mockRestore();
      cleanup();
    }
  });
});
