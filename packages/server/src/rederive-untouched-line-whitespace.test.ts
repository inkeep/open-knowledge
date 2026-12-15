import type { Document } from '@hocuspocus/server';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN, applyAgentMarkdownWrite } from './agent-sessions.ts';
import { applyDiskContentToDoc, FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { xmlTextContaining } from './fragment-text.test-helper.ts';
import { mdManager, schema } from './md-manager.ts';
import { setupServerObservers } from './server-observers.ts';

const docExtensions = createDocExtensions();

const SEED = '---\ntitle: All hands\n---\n\n- Bob: started\n- Carol: started\n';
const BOB = 'Bob:';
const CAROL_LINE = '- Carol: started';
const TYPIST_PAUSE_MS = 30_000;
const CALLOUT_FRONTMATTER = '---\ntitle: All hands\n---\n\n';
const CALLOUT_SEED = `${CALLOUT_FRONTMATTER}<Callout type="info">\n\n- Bob: started\n- Carol: started\n\n</Callout>\n\nWrap up\n`;

interface Rig {
  readonly server: Y.Doc;
  readonly bob: Y.Doc;
  replica(): Y.Doc;
  pushFrom(replica: Y.Doc, who: string): void;
  pullInto(replica: Y.Doc): void;
  dispose(): void;
}

function createRig(seed = SEED): Rig {
  const server = new Y.Doc();
  server.transact(() => applyDiskContentToDoc(server, seed), FILE_WATCHER_ORIGIN);
  const detach = setupServerObservers({
    doc: server,
    xmlFragment: server.getXmlFragment('default'),
    ytext: server.getText('source'),
    mdManager,
    schema,
    docName: 'all-hands/rederive-untouched-line',
  });
  const replica = (): Y.Doc => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(server));
    return doc;
  };
  return {
    server,
    bob: replica(),
    replica,
    pushFrom: (doc, who) =>
      Y.applyUpdate(server, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(server)), {
        source: 'connection',
        context: { origin: who },
      }),
    pullInto: (doc) => Y.applyUpdate(doc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(doc))),
    dispose: detach,
  };
}

function asDocument(ydoc: Y.Doc): Document {
  return {
    name: 'all-hands/rederive-untouched-line.md',
    awareness: undefined,
    getText: (n: string) => ydoc.getText(n),
    getMap: (n: string) => ydoc.getMap(n),
    getXmlFragment: (n: string) => ydoc.getXmlFragment(n),
    transact: (fn: () => void, origin?: unknown) => ydoc.transact(fn, origin),
    on: ydoc.on.bind(ydoc),
    off: ydoc.off.bind(ydoc),
  } as unknown as Document;
}

function bobsItem(doc: Y.Doc): string {
  return xmlTextContaining(doc.getXmlFragment('default'), BOB).toString();
}

function typeAtEndOfBobsItem(doc: Y.Doc, typed: string): void {
  doc.transact(() => {
    const node = xmlTextContaining(doc.getXmlFragment('default'), BOB);
    node.insert(node.length, typed);
  });
}

function sourceLine(doc: Y.Doc, needle: string): string | undefined {
  return doc
    .getText('source')
    .toString()
    .split('\n')
    .find((line) => line.includes(needle));
}

function serializedFragment(doc: Y.Doc): string {
  return mdManager.serialize(
    yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema).toJSON(),
  );
}

function editSourceFromReplica(rig: Rig, who: string, edit: (text: Y.Text) => void): void {
  const peer = rig.replica();
  peer.transact(() => edit(peer.getText('source')));
  rig.pushFrom(peer, who);
}

function writeAsAgent(rig: Rig, markdown: string, position: 'append' | 'replace'): void {
  rig.server.transact(
    () => applyAgentMarkdownWrite(docExtensions, asDocument(rig.server), markdown, position),
    AGENT_WRITE_ORIGIN,
  );
}

function currentSource(rig: Rig): string {
  return rig.server.getText('source').toString();
}

function typeShippedWithTrailingSpaceThenPause(rig: Rig): void {
  typeAtEndOfBobsItem(rig.bob, ' shipped ');
  rig.pushFrom(rig.bob, 'wysiwyg-bob');
  expect(sourceLine(rig.server, BOB)?.trimEnd()).toBe('- Bob: started shipped');
  expect(bobsItem(rig.server)).toBe('Bob: started shipped ');
  vi.setSystemTime(Date.now() + TYPIST_PAUSE_MS);
}

const WRITES_ON_ANOTHER_LINE: ReadonlyArray<{
  writer: string;
  landed: string;
  apply: (rig: Rig) => void;
}> = [
  {
    writer: 'a source keystroke on the Carol line',
    landed: '- Carol: started!',
    apply: (rig) =>
      editSourceFromReplica(rig, 'source-carol', (text) =>
        text.insert(text.toString().indexOf(CAROL_LINE) + CAROL_LINE.length, '!'),
      ),
  },
  {
    writer: 'an agent append below the list',
    landed: 'Agent note.',
    apply: (rig) => writeAsAgent(rig, 'Agent note.\n', 'append'),
  },
  {
    writer: 'an agent replace of the Carol line',
    landed: '- Carol: started!',
    apply: (rig) =>
      writeAsAgent(rig, currentSource(rig).replace(CAROL_LINE, `${CAROL_LINE}!`), 'replace'),
  },
  {
    writer: 'a file-watcher edit of the Carol line',
    landed: '- Carol: started!',
    apply: (rig) =>
      rig.server.transact(
        () =>
          applyDiskContentToDoc(
            rig.server,
            currentSource(rig).replace(CAROL_LINE, `${CAROL_LINE}!`),
          ),
        FILE_WATCHER_ORIGIN,
      ),
  },
  {
    writer: 'a two-hunk agent replace around Bob',
    landed: '- Alice: started\n- Bob: started shipped\n- Carol: started!',
    apply: (rig) =>
      writeAsAgent(
        rig,
        currentSource(rig)
          .replace('- Bob:', '- Alice: started\n- Bob:')
          .replace(CAROL_LINE, `${CAROL_LINE}!`),
        'replace',
      ),
  },
];

const WRITES_BESIDE_A_CALLOUT_TYPIST: ReadonlyArray<{
  writer: string;
  landed: string;
  apply: (rig: Rig) => void;
}> = [
  {
    writer: "a source keystroke on Carol's line",
    landed: '- Carol: started!',
    apply: (rig) =>
      editSourceFromReplica(rig, 'source-carol', (text) =>
        text.insert(text.toString().indexOf(CAROL_LINE) + CAROL_LINE.length, '!'),
      ),
  },
  {
    writer: 'a source keystroke after the Callout',
    landed: 'Wrap up!',
    apply: (rig) =>
      editSourceFromReplica(rig, 'source-carol', (text) =>
        text.insert(text.toString().indexOf('Wrap up') + 'Wrap up'.length, '!'),
      ),
  },
];

const WRITES_ON_BOBS_LINE: ReadonlyArray<{ writer: string; apply: (rig: Rig) => void }> = [
  {
    writer: 'a source-mode edit',
    apply: (rig) =>
      editSourceFromReplica(rig, 'source-bob', (text) => {
        const at = text.toString().indexOf('shipped');
        text.delete(at, 'shipped'.length);
        text.insert(at, 'done');
      }),
  },
  {
    writer: 'an agent replace',
    apply: (rig) =>
      writeAsAgent(
        rig,
        currentSource(rig).replace('- Bob: started shipped', '- Bob: started done'),
        'replace',
      ),
  },
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-05T16:32:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a re-derive caused by a Y.Text write on another line', () => {
  test.each(WRITES_ON_ANOTHER_LINE)(
    "$writer keeps a WYSIWYG typist's in-progress trailing space",
    ({ landed, apply }) => {
      const rig = createRig();
      try {
        typeShippedWithTrailingSpaceThenPause(rig);

        apply(rig);
        rig.pullInto(rig.bob);

        expect(serializedFragment(rig.server)).toContain(landed);
        expect(bobsItem(rig.server)).toBe('Bob: started shipped ');
        expect(bobsItem(rig.bob)).toBe('Bob: started shipped ');

        typeAtEndOfBobsItem(rig.bob, 'item');
        rig.pushFrom(rig.bob, 'wysiwyg-bob');
        rig.pullInto(rig.bob);

        expect(sourceLine(rig.server, BOB)).toBe('- Bob: started shipped item');
        expect(bobsItem(rig.server)).toBe('Bob: started shipped item');
        expect(bobsItem(rig.bob)).toBe('Bob: started shipped item');
      } finally {
        rig.dispose();
      }
    },
  );
});

describe('a re-derive caused by a Y.Text write beside a typist inside a JSX component', () => {
  test.each(WRITES_BESIDE_A_CALLOUT_TYPIST)(
    "$writer keeps a WYSIWYG typist's in-progress trailing space",
    ({ landed, apply }) => {
      const rig = createRig(CALLOUT_SEED);
      try {
        typeAtEndOfBobsItem(rig.bob, ' shipped ');
        rig.pushFrom(rig.bob, 'wysiwyg-bob');
        expect(currentSource(rig)).toBe(`${CALLOUT_FRONTMATTER}${serializedFragment(rig.server)}`);
        expect(sourceLine(rig.server, BOB)?.trim()).toBe('- Bob: started shipped');
        expect(bobsItem(rig.server)).toBe('Bob: started shipped ');
        vi.setSystemTime(Date.now() + TYPIST_PAUSE_MS);

        apply(rig);
        rig.pullInto(rig.bob);

        expect(serializedFragment(rig.server)).toContain(landed);
        expect(bobsItem(rig.server)).toBe('Bob: started shipped ');
        expect(bobsItem(rig.bob)).toBe('Bob: started shipped ');

        vi.setSystemTime(Date.now() + TYPIST_PAUSE_MS);
        typeAtEndOfBobsItem(rig.bob, 'item');
        rig.pushFrom(rig.bob, 'wysiwyg-bob');
        rig.pullInto(rig.bob);

        expect(sourceLine(rig.server, BOB)?.trimStart()).toBe('- Bob: started shipped item');
        expect(bobsItem(rig.server)).toBe('Bob: started shipped item');
        expect(bobsItem(rig.bob)).toBe('Bob: started shipped item');
      } finally {
        rig.dispose();
      }
    },
  );
});

describe('a re-derive caused by a Y.Text write on the typist line', () => {
  test.each(WRITES_ON_BOBS_LINE)(
    '$writer of the Bob line still lands in the fragment',
    ({ apply }) => {
      const rig = createRig();
      try {
        typeShippedWithTrailingSpaceThenPause(rig);

        apply(rig);
        rig.pullInto(rig.bob);

        expect(sourceLine(rig.server, BOB)?.trimEnd()).toBe('- Bob: started done');
        expect(bobsItem(rig.server).trimEnd()).toBe('Bob: started done');
        expect(bobsItem(rig.bob).trimEnd()).toBe('Bob: started done');
      } finally {
        rig.dispose();
      }
    },
  );
});
