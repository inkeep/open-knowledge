import { getParseHealth, resetParseHealth } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN } from './agent-sessions.ts';
import { composeAndWriteRawBody, deriveFragmentFromYtext } from './bridge-intake.ts';
import { __resetBridgeWatchdogForTests } from './bridge-watchdog.ts';
import { COMMITTED_PUBLICATION_ORIGIN } from './committed-publication.ts';
import { applyDiskContentToDoc, FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';
import { plainText, xmlTextContaining } from './fragment-text.test-helper.ts';
import { mdManager, schema } from './md-manager.ts';
import { resetMetrics } from './metrics.ts';
import { OBSERVER_SYNC_ORIGIN, setupServerObservers } from './server-observers.ts';

const PEER_ORIGIN = { source: 'connection', context: { origin: 'peer-update' } };

const UNREADABLE_AT = '\u0000';

const UNREADABLE = 'Unreadable block: ';

function failParsesHolding(marker: string): void {
  const parse = mdManager.parse.bind(mdManager);
  const parseToEditorMdast = mdManager.parseToEditorMdast.bind(mdManager);
  const overflow = () => new RangeError('Maximum call stack size exceeded');
  vi.spyOn(mdManager, 'parse').mockImplementation((markdown, opts) => {
    if (markdown.includes(marker)) throw overflow();
    return parse(markdown, opts);
  });
  vi.spyOn(mdManager, 'parseToEditorMdast').mockImplementation((markdown) => {
    if (markdown.includes(marker)) throw overflow();
    return parseToEditorMdast(markdown);
  });
}

interface Page {
  name: string;
  template: string;
  richEditBefore: string;
  sourceEditBefore: string;
}

const PAGES: Page[] = [
  {
    name: 'a single block that fails to parse',
    template: `${UNREADABLE_AT}Deep quote with *emphasis* and a [link](https://example.com).\n# Heading line in the same block\n1. step one of the list\n`,
    richEditBefore: 'Deep quote',
    sourceEditBefore: 'step one',
  },
  {
    name: 'a page whose every block fails to parse',
    template: `${UNREADABLE_AT}First block with **bold** text.\n\n${UNREADABLE_AT}Second block with _emphasis_ and \`code\`.\n`,
    richEditBefore: 'Second block',
    sourceEditBefore: 'First block',
  },
];

const bodyOf = (page: Page) => page.template.replaceAll(UNREADABLE_AT, UNREADABLE);

type Route =
  | 'source-mode load'
  | 'source-mode edit'
  | 'agent write'
  | 'file-watcher intake'
  | 'committed publication';

const ROUTES: Route[] = [
  'source-mode load',
  'source-mode edit',
  'agent write',
  'file-watcher intake',
  'committed publication',
];

const ENV_KEYS = ['NODE_ENV', 'OK_BRIDGE_THROW_ON_VIOLATION', 'OK_RETHROW_BRIDGE_LOSS'] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.NODE_ENV = 'production';
  delete process.env.OK_BRIDGE_THROW_ON_VIOLATION;
  delete process.env.OK_RETHROW_BRIDGE_LOSS;
  resetMetrics();
  resetParseHealth();
  __resetBridgeWatchdogForTests();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetParseHealth();
});

interface Rig {
  server: Y.Doc;
  editor: Y.Doc;
  viewer: Y.Doc;
  stop: () => void;
}

function startServer(server: Y.Doc): () => void {
  return setupServerObservers({
    doc: server,
    xmlFragment: server.getXmlFragment('default'),
    ytext: server.getText('source'),
    mdManager,
    schema,
    documentPath: 'whole-page-fallback.md',
  });
}

function rig(): Rig {
  const server = new Y.Doc();
  return { server, editor: new Y.Doc(), viewer: new Y.Doc(), stop: startServer(server) };
}

function push(peer: Y.Doc, server: Y.Doc): void {
  Y.applyUpdate(server, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(server)), PEER_ORIGIN);
}

function pull(server: Y.Doc, ...peers: Y.Doc[]): void {
  for (const peer of peers) {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server, Y.encodeStateVector(peer)));
  }
}

function markEveryBlockUnreadableInSource(doc: Y.Doc, template: string): void {
  const plain = template.split(UNREADABLE_AT);
  const ytext = doc.getText('source');
  let offset = plain[0].length;
  for (const piece of plain.slice(1)) {
    ytext.insert(offset, UNREADABLE);
    offset += UNREADABLE.length + piece.length;
  }
}

function seed(r: Rig, route: Route, page: Page): void {
  const { server } = r;
  const body = bodyOf(page);
  if (route === 'source-mode load') {
    r.viewer.getText('source').insert(0, body);
    push(r.viewer, server);
  } else if (route === 'source-mode edit') {
    r.viewer.getText('source').insert(0, page.template.replaceAll(UNREADABLE_AT, ''));
    push(r.viewer, server);
    pull(server, r.viewer);
    expect(getParseHealth().parseFallback.wholeDoc).toBe(0);
    r.viewer.transact(() => markEveryBlockUnreadableInSource(r.viewer, page.template));
    push(r.viewer, server);
  } else if (route === 'agent write') {
    server.transact(() => composeAndWriteRawBody(server, body, 'agent'), AGENT_WRITE_ORIGIN);
  } else if (route === 'file-watcher intake') {
    server.transact(() => applyDiskContentToDoc(server, body), FILE_WATCHER_ORIGIN);
  } else {
    server.transact(() => {
      server.getText('source').insert(0, body);
      deriveFragmentFromYtext(server);
    }, COMMITTED_PUBLICATION_ORIGIN);
  }
  pull(server, r.editor, r.viewer);
}

function insertInFragmentText(doc: Y.Doc, before: string, text: string): void {
  const node = xmlTextContaining(doc.getXmlFragment('default'), before);
  node.insert(plainText(node).indexOf(before), text);
}

function insertInSource(doc: Y.Doc, before: string, text: string): void {
  const ytext = doc.getText('source');
  const at = ytext.toString().indexOf(before);
  if (at < 0) throw new Error(`the source does not hold ${JSON.stringify(before)}`);
  ytext.insert(at, text);
}

function fragmentText(doc: Y.Doc): string {
  return doc
    .getXmlFragment('default')
    .toArray()
    .map((child) => (child instanceof Y.XmlElement ? child.toArray().join('') : child.toString()))
    .join('');
}

function expectWholePageFallback(r: Rig, body: string): void {
  expect(getParseHealth().parseFallback.wholeDoc).toBeGreaterThanOrEqual(1);
  expect(r.editor.getXmlFragment('default').length).toBe(1);
  expect(fragmentText(r.editor)).toBe(body);
}

function expectEveryCopy(r: Rig, expected: string): void {
  pull(r.server, r.editor, r.viewer);
  expect(r.server.getText('source').toString()).toBe(expected);
  expect(r.editor.getText('source').toString()).toBe(expected);
  expect(r.viewer.getText('source').toString()).toBe(expected);
  expect(fragmentText(r.viewer)).toBe(expected);
}

const RICH_EDIT = 'ZZ ';
const SOURCE_EDIT = 'YY ';

describe.each(PAGES)('$name, which the parser holds whole', (page) => {
  const body = bodyOf(page);
  const edited = body.replace(page.richEditBefore, `${RICH_EDIT}${page.richEditBefore}`);

  beforeEach(() => failParsesHolding(UNREADABLE));
  afterEach(() => vi.restoreAllMocks());

  test.each(ROUTES)(
    'after the %s, one rich-text edit keeps the page source plus only the edit',
    (route) => {
      const r = rig();
      try {
        seed(r, route, page);
        expectWholePageFallback(r, body);

        r.editor.transact(() => insertInFragmentText(r.editor, page.richEditBefore, RICH_EDIT));
        push(r.editor, r.server);

        expectEveryCopy(r, edited);
      } finally {
        r.stop();
      }
    },
  );

  test('after an agent write, one update carrying a rich-text edit and a source edit keeps both edits on the page source', () => {
    const r = rig();
    try {
      seed(r, 'agent write', page);
      expectWholePageFallback(r, body);

      r.editor.transact(() => {
        insertInFragmentText(r.editor, page.richEditBefore, RICH_EDIT);
        insertInSource(r.editor, page.sourceEditBefore, SOURCE_EDIT);
      });
      push(r.editor, r.server);

      expectEveryCopy(
        r,
        edited.replace(page.sourceEditBefore, `${SOURCE_EDIT}${page.sourceEditBefore}`),
      );
    } finally {
      r.stop();
    }
  });

  test('after the attach rebuild, one rich-text edit keeps the page source plus only the edit', () => {
    const server = new Y.Doc();
    server.transact(() => server.getText('source').insert(0, body), 'load');
    server.transact(() => deriveFragmentFromYtext(server), OBSERVER_SYNC_ORIGIN);
    const r: Rig = { server, editor: new Y.Doc(), viewer: new Y.Doc(), stop: startServer(server) };
    try {
      pull(server, r.editor, r.viewer);
      expectWholePageFallback(r, body);

      r.editor.transact(() => insertInFragmentText(r.editor, page.richEditBefore, RICH_EDIT));
      push(r.editor, r.server);

      expectEveryCopy(r, edited);
    } finally {
      r.stop();
    }
  });
});

describe('a page whose every block stops building its rich-text tree after it loaded', () => {
  const body = `${[
    '# Block one heading',
    'Block two has *emphasis* and a [link](https://example.com).',
    '- Block three list item\n- Block three second item',
    '> Block four quote',
    '1. Block five step\n2. Block five second step',
    'Block six with `code` and **bold**.',
  ].join('\n\n')}\n`;

  test('a source-mode edit, then one rich-text edit, keeps the page source plus only the edits', () => {
    const parse = mdManager.parse.bind(mdManager);
    let buildFails = false;
    const spy = vi.spyOn(mdManager, 'parse').mockImplementation((markdown, opts) => {
      if (buildFails && markdown.includes('Block')) {
        throw new RangeError('Invalid content for node doc');
      }
      return parse(markdown, opts);
    });
    const r = rig();
    try {
      r.viewer.getText('source').insert(0, body);
      push(r.viewer, r.server);
      pull(r.server, r.viewer);
      expect(r.server.getXmlFragment('default').length).toBeGreaterThan(1);

      buildFails = true;
      insertInSource(r.viewer, 'Block six', SOURCE_EDIT);
      push(r.viewer, r.server);
      pull(r.server, r.editor, r.viewer);
      const sourceEdited = body.replace('Block six', `${SOURCE_EDIT}Block six`);
      expectWholePageFallback(r, sourceEdited);

      r.editor.transact(() => insertInFragmentText(r.editor, 'Block two', RICH_EDIT));
      push(r.editor, r.server);

      expectEveryCopy(r, sourceEdited.replace('Block two', `${RICH_EDIT}Block two`));
    } finally {
      r.stop();
      spy.mockRestore();
    }
  });
});
