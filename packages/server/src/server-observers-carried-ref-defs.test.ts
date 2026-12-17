import { getParseHealth, resetParseHealth } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN } from './agent-sessions.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { __resetBridgeWatchdogForTests } from './bridge-watchdog.ts';
import { applyDiskContentToDoc, FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';
import { plainText, xmlTextContaining } from './fragment-text.test-helper.ts';
import { mdManager, schema } from './md-manager.ts';
import { resetMetrics } from './metrics.ts';
import { PARSER_OVERFLOW_NEST } from './parser-overflow-nest.test-helper.ts';
import { setupServerObservers } from './server-observers.ts';

const PEER_ORIGIN = { source: 'connection', context: { origin: 'peer-update' } };
const RICH_EDIT = 'ZZ ';

interface Page {
  name: string;
  body: string;
  definitions: number;
  brokenBlocks: number;
  richEditBefore: string;
}

const PAGES: Page[] = [
  {
    name: 'one definition before a block that fails to parse',
    body: '[link][ref1]\n\n[ref1]: https://example.com\n\n<Foo>broken</Bar>\n\nAnother [link][ref1]\n',
    definitions: 1,
    brokenBlocks: 1,
    richEditBefore: 'Another',
  },
  {
    name: 'several definitions around several blocks that fail to parse',
    body: '[a]: https://a.example\n\n[b]: https://b.example "B"\n\n<Foo>one</Bar>\n\n[c]: https://c.example\n\n<Baz>two</Qux>\n\nSee [x][a], [y][b] and [z][c].\n',
    definitions: 3,
    brokenBlocks: 2,
    richEditBefore: 'See',
  },
  {
    name: 'one definition before a block whose parse error has no position',
    body: `[link][ref1]\n\n[ref1]: https://example.com\n\nAnother [link][ref1]\n\n${PARSER_OVERFLOW_NEST}deep\n`,
    definitions: 1,
    brokenBlocks: 1,
    richEditBefore: 'Another',
  },
  {
    name: 'one footnote definition before a block that fails to parse',
    body: 'See[^1]\n\n[^1]: Smith\n\n<Foo>broken</Bar>\n\nAgain[^1]\n',
    definitions: 1,
    brokenBlocks: 1,
    richEditBefore: 'Again',
  },
  {
    name: 'a footnote definition and a link definition before a block that fails to parse',
    body: '[^1]: Smith\n\n[ref]: https://x.example\n\n<Foo>broken</Bar>\n\nAgain[^1] and [r][ref]\n',
    definitions: 2,
    brokenBlocks: 1,
    richEditBefore: 'Again',
  },
];

type Route = 'source-mode load' | 'agent write' | 'file-watcher intake';
const ROUTES: Route[] = ['source-mode load', 'agent write', 'file-watcher intake'];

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

function push(peer: Y.Doc, server: Y.Doc): void {
  Y.applyUpdate(server, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(server)), PEER_ORIGIN);
}

function pull(server: Y.Doc, ...peers: Y.Doc[]): void {
  for (const peer of peers) {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server, Y.encodeStateVector(peer)));
  }
}

function seed(server: Y.Doc, writer: Y.Doc, route: Route, body: string): void {
  if (route === 'source-mode load') {
    writer.getText('source').insert(0, body);
    push(writer, server);
  } else if (route === 'agent write') {
    server.transact(() => composeAndWriteRawBody(server, body, 'agent'), AGENT_WRITE_ORIGIN);
  } else {
    server.transact(() => applyDiskContentToDoc(server, body), FILE_WATCHER_ORIGIN);
  }
}

const DEFINITION_NODES = new Set(['linkRefDef', 'footnoteDefinition']);

function topLevelNodes(doc: Y.Doc, names: Set<string>): number {
  return doc
    .getXmlFragment('default')
    .toArray()
    .filter((child) => child instanceof Y.XmlElement && names.has(child.nodeName)).length;
}

describe.each(PAGES)('a page with $name', (page) => {
  const edited = page.body.replace(page.richEditBefore, `${RICH_EDIT}${page.richEditBefore}`);

  test.each(ROUTES)(
    'after the %s, one rich-text edit keeps each definition once and the page source plus only the edit',
    (route) => {
      const server = new Y.Doc();
      const editor = new Y.Doc();
      const viewer = new Y.Doc();
      const stop = setupServerObservers({
        doc: server,
        xmlFragment: server.getXmlFragment('default'),
        ytext: server.getText('source'),
        mdManager,
        schema,
        documentPath: 'carried-link-definitions.md',
      });
      try {
        seed(server, viewer, route, page.body);
        pull(server, editor, viewer);
        expect(server.getText('source').toString()).toBe(page.body);
        expect(getParseHealth().parseFallback).toMatchObject({
          blockLevel: page.brokenBlocks,
          wholeDoc: 0,
        });
        expect(topLevelNodes(editor, new Set(['rawMdxFallback']))).toBe(page.brokenBlocks);

        editor.transact(() => {
          const node = xmlTextContaining(editor.getXmlFragment('default'), page.richEditBefore);
          node.insert(plainText(node).indexOf(page.richEditBefore), RICH_EDIT);
        });
        push(editor, server);
        pull(server, editor, viewer);

        expect(server.getText('source').toString()).toBe(edited);
        expect(editor.getText('source').toString()).toBe(edited);
        expect(viewer.getText('source').toString()).toBe(edited);
        expect(topLevelNodes(viewer, DEFINITION_NODES)).toBe(page.definitions);
      } finally {
        stop();
      }
    },
  );
});
