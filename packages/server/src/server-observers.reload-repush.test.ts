import {
  MarkdownManager,
  prependFrontmatter,
  sharedExtensions,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { expectKnownBug } from '../../../test-support/known-bug.vitest.test-helper';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { __resetBridgeWatchdogForTests } from './bridge-watchdog.ts';
import { FILE_WATCHER_ORIGIN } from './external-change.ts';
import { resetMetrics } from './metrics.ts';
import { setupServerObservers } from './server-observers.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

const FM = '---\ntitle: All hands\n---\n';

function bodyWith(bullets: readonly string[]): string {
  return ['# All hands', '', ...bullets.map((b) => `- ${b}`), '', 'Notes go here.', ''].join('\n');
}

function documentWith(bullets: readonly string[]): string {
  return `${FM}\n${bodyWith(bullets)}`;
}

const SEED = documentWith(['Alice: started', 'Bob: started', 'Carol: started']);

const ENV_KEYS = ['NODE_ENV', 'OK_RETHROW_BRIDGE_LOSS', 'OK_BRIDGE_THROW_ON_VIOLATION'] as const;

function canonicalOf(raw: string): string {
  const { frontmatter, body } = stripFrontmatter(raw);
  return prependFrontmatter(frontmatter, mdManager.serialize(mdManager.parseWithFallback(body)));
}

function fragmentBody(doc: Y.Doc): string {
  return mdManager.serialize(
    yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema).toJSON(),
  );
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function textNodeContaining(doc: Y.Doc, needle: string): Y.XmlText {
  let found: Y.XmlText | null = null;
  const walk = (node: Y.XmlFragment | Y.XmlElement): void => {
    for (let i = 0; i < node.length; i++) {
      const child = node.get(i);
      if (child instanceof Y.XmlText && child.toString().includes(needle)) found = child;
      else if (child instanceof Y.XmlElement) walk(child);
    }
  };
  walk(doc.getXmlFragment('default'));
  if (found === null) throw new Error(`no fragment text node containing ${JSON.stringify(needle)}`);
  return found;
}

function insertBulletAfter(doc: Y.Doc, needle: string, text: string): void {
  const paragraph = textNodeContaining(doc, needle).parent as Y.XmlElement;
  const listItem = paragraph.parent as Y.XmlElement;
  const list = listItem.parent as Y.XmlElement;
  let index = -1;
  for (let i = 0; i < list.length; i++) if (list.get(i) === listItem) index = i;
  doc.transact(() => {
    const item = new Y.XmlElement(listItem.nodeName);
    for (const [key, value] of Object.entries(listItem.getAttributes())) {
      item.setAttribute(key, value as string);
    }
    const para = new Y.XmlElement(paragraph.nodeName);
    const run = new Y.XmlText();
    run.insert(0, text);
    para.insert(0, [run]);
    item.insert(0, [para]);
    list.insert(index + 1, [item]);
  });
}

function appendToLine(doc: Y.Doc, needle: string, suffix: string): void {
  const run = textNodeContaining(doc, needle);
  doc.transact(() => run.insert(run.length, suffix));
}

function attachObservers(doc: Y.Doc): () => void {
  return setupServerObservers({
    doc,
    xmlFragment: doc.getXmlFragment('default'),
    ytext: doc.getText('source'),
    mdManager,
    schema,
    documentPath: 'all-hands/reset',
  });
}

const connectionOrigin = (who: string) => ({
  source: 'connection' as const,
  context: { origin: who },
});

function pushToServer(server: Y.Doc, client: Y.Doc, who: string): void {
  Y.applyUpdate(
    server,
    Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)),
    connectionOrigin(who),
  );
}

function pullFromServer(server: Y.Doc, client: Y.Doc): void {
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server, Y.encodeStateVector(client)));
}

function settle(server: Y.Doc): void {
  const snapshot = () =>
    JSON.stringify([server.getText('source').toString(), fragmentBody(server)]);
  for (let round = 0; round < 8; round++) {
    const before = snapshot();
    vi.setSystemTime(Date.now() + 5_000);
    server.transact(() => {}, connectionOrigin('next-drain'));
    if (snapshot() === before) return;
  }
  throw new Error('the server bridge did not reach a fixed point after the re-push');
}

interface ReplayShape {
  readonly name: string;
  readonly ackedLine: string;
  readonly unackedEdit: { readonly onLine: string; readonly suffix: string };
  readonly expectedBullets: readonly string[];
}

const LINE_ABOVE: ReplayShape = {
  name: 'the unacknowledged edit is on the line above the replayed bullet',
  ackedLine: 'Bob: demo of the new sync engine on Friday',
  unackedEdit: { onLine: 'Bob: started', suffix: ' and more' },
  expectedBullets: [
    'Alice: started',
    'Bob: started and more',
    'Bob: demo of the new sync engine on Friday',
    'Carol: started',
  ],
};

const KEEPS_TYPING: ReplayShape = {
  name: 'the unacknowledged edit keeps typing on the replayed bullet',
  ackedLine: 'Bob: demo of the new sync engine',
  unackedEdit: { onLine: 'Bob: demo of the new sync engine', suffix: ' on Friday' },
  expectedBullets: [
    'Alice: started',
    'Bob: started',
    'Bob: demo of the new sync engine on Friday',
    'Carol: started',
  ],
};

const REPLAY_SHAPES: readonly ReplayShape[] = [LINE_ABOVE, KEEPS_TYPING];

function replayAfterLossyReload(shape: ReplayShape): {
  observed: Record<string, unknown>;
  expected: Record<string, unknown>;
} {
  const oldInstance = new Y.Doc();
  oldInstance.transact(
    () => composeAndWriteRawBody(oldInstance, SEED, 'file-watcher'),
    FILE_WATCHER_ORIGIN,
  );
  const detachOld = attachObservers(oldInstance);

  const bob = new Y.Doc();
  Y.applyUpdate(bob, Y.encodeStateAsUpdate(oldInstance));
  const persisted = Y.encodeStateAsUpdate(oldInstance);

  insertBulletAfter(bob, 'Bob: started', shape.ackedLine);
  pushToServer(oldInstance, bob, 'bob');
  pullFromServer(oldInstance, bob);
  expect(bob.getText('source').toString()).toContain(`- ${shape.ackedLine}\n`);

  appendToLine(bob, shape.unackedEdit.onLine, shape.unackedEdit.suffix);
  pushToServer(oldInstance, bob, 'bob');
  detachOld();

  vi.setSystemTime(Date.now() + 11_000);
  const newInstance = new Y.Doc();
  Y.applyUpdate(newInstance, persisted);
  const detachNew = attachObservers(newInstance);
  expect(newInstance.getText('source').toString()).toBe(SEED);

  vi.setSystemTime(Date.now() + 300);
  pushToServer(newInstance, bob, 'bob-reconnect');
  settle(newInstance);

  const ytext = newInstance.getText('source').toString();
  const body = fragmentBody(newInstance);
  detachNew();

  return {
    observed: {
      replayedLineInYText: occurrences(ytext, shape.ackedLine),
      replayedLineInFragment: occurrences(body, shape.ackedLine),
      ytext,
      fragment: body,
    },
    expected: {
      replayedLineInYText: 1,
      replayedLineInFragment: 1,
      ytext: documentWith(shape.expectedBullets),
      fragment: bodyWith(shape.expectedBullets),
    },
  };
}

describe('reload from an older persisted state, then a client re-push', () => {
  let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.NODE_ENV = 'production';
    delete process.env.OK_RETHROW_BRIDGE_LOSS;
    delete process.env.OK_BRIDGE_THROW_ON_VIOLATION;
    __resetBridgeWatchdogForTests();
    resetMetrics();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-05T16:36:50Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('precondition: the seed and every expected document are round-trip byte-stable', () => {
    expect(canonicalOf(SEED)).toBe(SEED);
    for (const shape of REPLAY_SHAPES) {
      const expected = documentWith(shape.expectedBullets);
      expect(canonicalOf(expected)).toBe(expected);
    }
  });

  test(`the replayed edit lands exactly once: ${LINE_ABOVE.name}`, () => {
    const { observed, expected } = replayAfterLossyReload(LINE_ABOVE);
    expect(observed).toEqual(expected);
  });

  test('the replayed edit lands exactly once: the unacknowledged edit keeps typing on the replayed bullet (known gap, pending the provenance-aware replay dedup spec)', {
    tags: ['known-bug'],
    meta: {
      issue: 'https://linear.app/inkeep/issue/PRD-9031',
      owner: 'get-main-green',
      until: '2026-12-31',
    },
  }, async () => {
    const { observed, expected } = replayAfterLossyReload(KEEPS_TYPING);
    await expectKnownBug(/expected \{ replayedLineInYText: 2, /, () => {
      expect(observed).toEqual(expected);
    });
  });
});
