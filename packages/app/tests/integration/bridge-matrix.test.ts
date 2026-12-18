import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { markUserTyping } from '../../src/editor/observers';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentPatch,
  agentUndoRequest,
  agentWriteMd,
  agentWriteMdSession,
  assertBridgeInvariant,
  awaitConvergedServerText,
  createTestClient,
  createTestServer,
  mdManager,
  pollUntil,
  readTestDoc,
  schema,
  serializeFragment,
  type TestClient,
  type TestServer,
  testReset,
} from './test-harness';

function applyMarkdownToFragment(client: TestClient, md: string): void {
  const json = mdManager.parse(md);
  const pmNode = schema.nodeFromJSON(json);
  const meta = { mapping: new Map(), isOMark: new Map() };
  updateYFragment(client.doc, client.fragment, pmNode, meta);
}

function appendParagraphToFragment(client: TestClient, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const ytext = new Y.XmlText();
  ytext.applyDelta([{ insert: text }]);
  paragraph.insert(0, [ytext]);
  client.fragment.push([paragraph]);
}

function appendWikiLinkToFragment(
  client: TestClient,
  target: string,
  anchor?: string | null,
  alias?: string | null,
): void {
  const paragraph = new Y.XmlElement('paragraph');
  const wikiLink = new Y.XmlElement('wikiLink');
  wikiLink.setAttribute('target', target);
  if (anchor) wikiLink.setAttribute('anchor', anchor);
  if (alias) wikiLink.setAttribute('alias', alias);
  paragraph.insert(0, [wikiLink]);
  client.fragment.push([paragraph]);
}

function normalizeMarkdown(md: string): string {
  return md
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n+$/, '');
}

function assertClientsConverged(...clients: TestClient[]): void {
  const normalized = clients.map((client) => normalizeMarkdown(client.ytext.toString()));
  for (const client of clients) {
    assertBridgeInvariant(client.ytext, client.fragment);
  }
  for (let i = 1; i < normalized.length; i++) {
    expect(normalized[i]).toBe(normalized[0]);
  }
}

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('smoke', () => {
  test('server starts, client connects, basic round-trip works', async () => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '# Hello World', { documentPath: client.documentPath });
      await pollUntil(() => client.ytext.toString().includes('Hello World'), 5000);
      expect(client.ytext.toString()).toContain('Hello World');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });
});

describe('wysiwyg-keyboard-typing: WYSIWYG writes', () => {
  test.concurrent('wysiwyg-keyboard-typing→Y.Text: local XmlFragment edit propagates to Y.Text via Observer A', async ({
    expect,
  }) => {
    const client = await createTestClient(server.port);
    try {
      applyMarkdownToFragment(client, '# WYSIWYG Heading\n\nSome paragraph content.');
      await pollUntil(() => client.ytext.toString().includes('WYSIWYG Heading'), 5000);
      expect(client.ytext.toString()).toContain('WYSIWYG Heading');
      expect(client.ytext.toString()).toContain('Some paragraph content');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test.concurrent('wysiwyg-keyboard-typing→Disk: local XmlFragment edit persists to .md file', async ({
    expect,
  }) => {
    const client = await createTestClient(server.port);
    try {
      applyMarkdownToFragment(client, '# Disk Test\n\nThis should persist.');
      await pollUntil(
        () => readTestDoc(server.contentDir, client.documentPath).includes('Disk Test'),
        5000,
      );
      const diskContent = readTestDoc(server.contentDir, client.documentPath);
      expect(diskContent).toContain('Disk Test');
      expect(diskContent).toContain('This should persist');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });
});

describe('source-codemirror-typing: source mode writes', () => {
  test.concurrent('source-codemirror-typing→XmlFragment: local Y.Text edit propagates to XmlFragment via Observer B', async ({
    expect,
  }) => {
    const client = await createTestClient(server.port);
    try {
      client.doc.transact(() => {
        client.ytext.insert(0, '# Source Heading\n\nTyped in source mode.');
      });
      await pollUntil(() => serializeFragment(client.fragment).includes('Source Heading'), 5000);
      const fragContent = serializeFragment(client.fragment);
      expect(fragContent).toContain('Source Heading');
      expect(fragContent).toContain('Typed in source mode');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test.concurrent('source-codemirror-typing→Disk: local Y.Text edit persists to .md file', async ({
    expect,
  }) => {
    const client = await createTestClient(server.port);
    try {
      client.doc.transact(() => {
        client.ytext.insert(0, '# Source Disk\n\nShould reach disk.');
      });
      await pollUntil(
        () => readTestDoc(server.contentDir, client.documentPath).includes('Source Disk'),
        5000,
      );
      const diskContent = readTestDoc(server.contentDir, client.documentPath);
      expect(diskContent).toContain('Source Disk');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });
});

describe('agent-api-write: agent writes', () => {
  test.concurrent('agent-api-write→Y.Text: agent-write-md propagates to client Y.Text', async ({
    expect,
  }) => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '# Agent Heading\n\nAgent wrote this.', {
        documentPath: client.documentPath,
      });
      await pollUntil(() => client.ytext.toString().includes('Agent Heading'), 5000);
      expect(client.ytext.toString()).toContain('Agent Heading');
      expect(client.ytext.toString()).toContain('Agent wrote this');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test.concurrent('agent-api-write→XmlFragment: agent-write-md propagates to client XmlFragment', async ({
    expect,
  }) => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '# Agent Fragment\n\nVisible in WYSIWYG.', {
        documentPath: client.documentPath,
      });
      await pollUntil(() => serializeFragment(client.fragment).includes('Agent Fragment'), 5000);
      const fragContent = serializeFragment(client.fragment);
      expect(fragContent).toContain('Agent Fragment');
      expect(fragContent).toContain('Visible in WYSIWYG');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test.concurrent('agent-api-write→Disk: agent-write-md persists to .md file', async ({
    expect,
  }) => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '# Agent Disk\n\nPersisted by agent.', {
        documentPath: client.documentPath,
      });
      await pollUntil(
        () => readTestDoc(server.contentDir, client.documentPath).includes('Agent Disk'),
        5000,
      );
      const diskContent = readTestDoc(server.contentDir, client.documentPath);
      expect(diskContent).toContain('Agent Disk');
      expect(diskContent).toContain('Persisted by agent');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test.concurrent('agent-api-write-patch→Y.Text: agent-patch replaces target span in Y.Text', async ({
    expect,
  }) => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '# Header\n\nOriginal body text.', {
        documentPath: client.documentPath,
      });
      await pollUntil(() => client.ytext.toString().includes('Original body text'), 5000);

      const result = await agentPatch(
        server.port,
        'Original body text',
        'Replaced body text',
        client.documentPath,
      );
      expect(result.ok).toBe(true);
      await pollUntil(() => client.ytext.toString().includes('Replaced body text'), 5000);
      expect(client.ytext.toString()).not.toContain('Original body text');
      expect(client.ytext.toString()).toContain('Header');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test.concurrent('agent-api-write-patch→XmlFragment: agent-patch propagates to XmlFragment', async ({
    expect,
  }) => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '# Title\n\nFoo bar baz qux.', {
        documentPath: client.documentPath,
      });
      await pollUntil(() => serializeFragment(client.fragment).includes('Foo bar'), 5000);

      const result = await agentPatch(server.port, 'Foo bar', 'FOO BAR', client.documentPath);
      expect(result.ok).toBe(true);
      await pollUntil(() => serializeFragment(client.fragment).includes('FOO BAR'), 5000);
      const fragContent = serializeFragment(client.fragment);
      expect(fragContent).toContain('FOO BAR');
      expect(fragContent).toContain('baz qux');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test.concurrent('agent-api-write-patch: agent-patch with unknown find text returns 404 without mutating', async ({
    expect,
  }) => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '# Seed\n\nUntouched content.', {
        documentPath: client.documentPath,
      });
      await pollUntil(() => client.ytext.toString().includes('Untouched content'), 5000);

      const before = client.ytext.toString();
      const result = await agentPatch(
        server.port,
        'text-that-is-not-in-the-document',
        'replacement',
        client.documentPath,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.status).toBe(404);
      await wait(300);
      expect(client.ytext.toString()).toBe(before);
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });
});

describe('file-watcher-disk-to-crdt: disk writes', () => {
  test('file-watcher-disk-to-crdt→Y.Text: disk file change propagates to client Y.Text', async () => {
    await testReset(server.port);
    const client = await createTestClient(server.port, 'test-doc.md');
    try {
      writeFileSync(
        join(server.contentDir, 'test-doc.md'),
        '# From Disk\n\nWritten externally.',
        'utf-8',
      );
      await pollUntil(() => client.ytext.toString().includes('From Disk'), 10_000);
      expect(client.ytext.toString()).toContain('Written externally');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test('file-watcher-disk-to-crdt→XmlFragment: disk file change propagates to client XmlFragment', async () => {
    await testReset(server.port);
    const client = await createTestClient(server.port, 'test-doc.md');
    try {
      writeFileSync(
        join(server.contentDir, 'test-doc.md'),
        '# Disk Fragment\n\nVisible in WYSIWYG from disk.',
        'utf-8',
      );
      await pollUntil(() => serializeFragment(client.fragment).includes('Disk Fragment'), 10_000);
      const fragContent = serializeFragment(client.fragment);
      expect(fragContent).toContain('Visible in WYSIWYG from disk');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });
});

describe('initial sync and test isolation', () => {
  test('initial sync: server with existing .md file populates client', async () => {
    await testReset(server.port);
    writeFileSync(
      join(server.contentDir, 'test-doc.md'),
      '# Pre-existing\n\nAlready on disk.',
      'utf-8',
    );

    const client = await createTestClient(server.port, 'test-doc.md');
    try {
      await pollUntil(() => client.ytext.toString().includes('Pre-existing'), 5000);
      expect(client.ytext.toString()).toContain('Already on disk');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test('opening a file without edits does not rewrite disk in normalized form', async () => {
    const documentPath = `no-op-store-${crypto.randomUUID()}.md`;
    const originalBytes = '# Title\n\n| A | B |\n| - | - |\n| 1 | 22 |\n';
    const filePath = join(server.contentDir, documentPath);
    writeFileSync(filePath, originalBytes, 'utf-8');
    await server.settleLocalFiles();

    const client = await createTestClient(server.port, documentPath);
    try {
      await pollUntil(() => client.ytext.toString().includes('Title'), 5000);
      await wait(800);

      const diskAfter = readTestDoc(server.contentDir, documentPath);
      expect(diskAfter).toBe(originalBytes);
    } finally {
      await client.cleanup();
    }
  });

  test('opening a file with frontmatter without edits does not rewrite disk', async () => {
    const documentPath = `no-op-fm-${crypto.randomUUID()}.md`;
    const originalBytes =
      '---\ntitle: Test\ntags: [a, b]\n---\n\n# Content\n\n| A | B |\n| - | - |\n| 1 | 22 |\n';
    const filePath = join(server.contentDir, documentPath);
    writeFileSync(filePath, originalBytes, 'utf-8');
    await server.settleLocalFiles();

    const client = await createTestClient(server.port, documentPath);
    try {
      await pollUntil(() => client.ytext.toString().includes('Content'), 5000);
      await wait(800);

      const diskAfter = readTestDoc(server.contentDir, documentPath);
      expect(diskAfter).toBe(originalBytes);
    } finally {
      await client.cleanup();
    }
  });

  test('test-reset isolates state between tests', async () => {
    await testReset(server.port);
    const client1 = await createTestClient(server.port, 'test-doc.md');
    await agentWriteMd(server.port, '# Stale Content\n\nShould be gone after reset.', {
      documentPath: 'test-doc.md',
    });
    await pollUntil(() => client1.ytext.toString().includes('Stale Content'), 5000);
    expect(client1.ytext.toString()).toContain('Stale Content');
    await client1.cleanup();

    await testReset(server.port);

    const client2 = await createTestClient(server.port, 'test-doc.md');
    try {
      await wait(300);
      expect(client2.ytext.toString()).not.toContain('Stale Content');
    } finally {
      await client2.cleanup();
    }
  });
});

describe('multi-client sync', () => {
  let clientA: TestClient;
  let clientB: TestClient;

  beforeEach(async () => {
    await testReset(server.port);
    clientA = await createTestClient(server.port, 'test-doc.md', { skipInvariantWatcher: true });
    clientB = await createTestClient(server.port, 'test-doc.md', { skipInvariantWatcher: true });
  });

  afterEach(async () => {
    await clientA?.cleanup();
    await clientB?.cleanup();
  });

  test('client A WYSIWYG edit propagates to client B source view', async () => {
    appendParagraphToFragment(clientA, 'Client A wrote from WYSIWYG.');

    await pollUntil(() => clientB.ytext.toString().includes('Client A wrote from WYSIWYG.'), 5000);

    expect(clientB.ytext.toString()).toContain('Client A wrote from WYSIWYG.');
    expect(serializeFragment(clientB.fragment)).toContain('Client A wrote from WYSIWYG.');
    assertClientsConverged(clientA, clientB);
  });

  test('client A source edit propagates to client B WYSIWYG view', async () => {
    clientA.doc.transact(() => {
      clientA.ytext.insert(0, '# Shared Heading\n\nClient A typed from source mode.\n');
    }, 'user-edit');

    await pollUntil(
      () => serializeFragment(clientB.fragment).includes('Client A typed from source mode.'),
      5000,
    );

    expect(serializeFragment(clientB.fragment)).toContain('Shared Heading');
    expect(serializeFragment(clientB.fragment)).toContain('Client A typed from source mode.');
    assertClientsConverged(clientA, clientB);
  });

  test('agent write after two-client cross-mode edits propagate preserves all contributions', async () => {
    await agentWriteMd(server.port, '# Shared Base\n\nSeed content.', {
      documentPath: 'test-doc.md',
    });
    await pollUntil(() => clientA.ytext.toString().includes('Seed content.'), 5000);
    await pollUntil(() => clientB.ytext.toString().includes('Seed content.'), 5000);

    appendParagraphToFragment(clientA, 'CLIENT-A-WYSIWYG-EDIT');

    clientB.doc.transact(() => {
      clientB.ytext.insert(clientB.ytext.length, '\n\nCLIENT-B-SOURCE-EDIT\n');
    }, 'user-edit');

    await pollUntil(() => clientA.ytext.toString().includes('CLIENT-B-SOURCE-EDIT'), 5000);
    await pollUntil(() => clientB.ytext.toString().includes('CLIENT-A-WYSIWYG-EDIT'), 5000);
    for (const c of [clientA, clientB]) await awaitConvergedServerText(server, c);

    await agentWriteMd(server.port, '## Agent Contribution\n\nSERVER-AGENT-CONTENT', {
      documentPath: 'test-doc.md',
    });

    await pollUntil(() => clientA.ytext.toString().includes('SERVER-AGENT-CONTENT'), 5000);
    await pollUntil(() => clientB.ytext.toString().includes('SERVER-AGENT-CONTENT'), 5000);
    await pollUntil(() => clientA.ytext.toString().includes('CLIENT-B-SOURCE-EDIT'), 5000);
    await pollUntil(() => clientB.ytext.toString().includes('CLIENT-A-WYSIWYG-EDIT'), 5000);

    expect(clientA.ytext.toString()).toContain('CLIENT-A-WYSIWYG-EDIT');
    expect(clientA.ytext.toString()).toContain('CLIENT-B-SOURCE-EDIT');
    expect(clientA.ytext.toString()).toContain('SERVER-AGENT-CONTENT');
    expect(clientB.ytext.toString()).toContain('CLIENT-A-WYSIWYG-EDIT');
    expect(clientB.ytext.toString()).toContain('CLIENT-B-SOURCE-EDIT');
    expect(clientB.ytext.toString()).toContain('SERVER-AGENT-CONTENT');
    assertClientsConverged(clientA, clientB);
  });

  test('wiki-link atom node inserted by client A converges on client B', async () => {
    appendWikiLinkToFragment(clientA, 'test-page', 'Heading', 'Display');

    await pollUntil(() => clientB.ytext.toString().includes('[[test-page#Heading|Display]]'), 5000);

    expect(clientB.ytext.toString()).toContain('[[test-page#Heading|Display]]');
    assertClientsConverged(clientA, clientB);
  });

  test('wiki-link atom node mixed with text in same paragraph converges across clients', async () => {
    const paragraph = new Y.XmlElement('paragraph');
    const before = new Y.XmlText();
    before.applyDelta([{ insert: 'See ' }]);
    const wikiLink = new Y.XmlElement('wikiLink');
    wikiLink.setAttribute('target', 'Page');
    wikiLink.setAttribute('anchor', 'Section');
    wikiLink.setAttribute('alias', 'here');
    const after = new Y.XmlText();
    after.applyDelta([{ insert: ' for details.' }]);
    paragraph.insert(0, [before, wikiLink, after]);
    clientA.fragment.push([paragraph]);

    await pollUntil(() => clientB.ytext.toString().includes('[[Page#Section|here]]'), 5000);

    expect(clientB.ytext.toString()).toContain('See [[Page#Section|here]] for details.');
    assertClientsConverged(clientA, clientB);
  });

  test('wiki-link written as raw source text by client B materializes as atom node on client A', async () => {
    clientB.doc.transact(() => {
      clientB.ytext.insert(0, 'See [[Page#Section|here]] for details.\n');
    }, 'user-edit');

    await pollUntil(
      () => serializeFragment(clientA.fragment).includes('[[Page#Section|here]]'),
      5000,
    );

    expect(serializeFragment(clientA.fragment)).toContain('See [[Page#Section|here]] for details.');
    expect(clientA.ytext.toString()).toContain('See [[Page#Section|here]] for details.');

    const pmJson = JSON.stringify(
      yXmlFragmentToProseMirrorRootNode(clientA.fragment, schema).toJSON(),
    );
    expect(pmJson).toContain('"type":"wikiLink"');
    expect(pmJson).toContain('"target":"Page"');
    expect(pmJson).toContain('"anchor":"Section"');
    expect(pmJson).toContain('"alias":"here"');

    assertClientsConverged(clientA, clientB);
  });
});

describe('multi-client sync on an isolated document', () => {
  let clientA: TestClient;
  let clientB: TestClient;

  beforeEach(async () => {
    clientA = await createTestClient(server.port, undefined, { skipInvariantWatcher: true });
    clientB = await createTestClient(server.port, clientA.documentPath, {
      skipInvariantWatcher: true,
    });
  });

  afterEach(async () => {
    await clientA?.cleanup();
    await clientB?.cleanup();
  });

  test('simultaneous cross-mode edits on two clients converge', async () => {
    await agentWriteMd(server.port, '# Shared Base\n\nStarting point.', {
      documentPath: clientA.documentPath,
    });
    await pollUntil(() => clientA.ytext.toString().includes('Shared Base'), 5000);
    await pollUntil(() => clientB.ytext.toString().includes('Shared Base'), 5000);

    appendParagraphToFragment(clientA, 'CLIENT-A-WYSIWYG-MARKER');

    clientB.doc.transact(() => {
      clientB.ytext.insert(clientB.ytext.length, '\n\nCLIENT-B-SOURCE-MARKER\n');
    }, 'user-edit');

    await pollUntil(() => clientA.ytext.toString().includes('CLIENT-B-SOURCE-MARKER'), 5000);
    await pollUntil(() => clientB.ytext.toString().includes('CLIENT-A-WYSIWYG-MARKER'), 5000);
    for (const c of [clientA, clientB]) await awaitConvergedServerText(server, c);

    expect(clientA.ytext.toString()).toContain('CLIENT-A-WYSIWYG-MARKER');
    expect(clientA.ytext.toString()).toContain('CLIENT-B-SOURCE-MARKER');
    expect(clientB.ytext.toString()).toContain('CLIENT-A-WYSIWYG-MARKER');
    expect(clientB.ytext.toString()).toContain('CLIENT-B-SOURCE-MARKER');
    assertClientsConverged(clientA, clientB);
  });

  test('a local WYSIWYG edit and a concurrent remote source edit on a seeded document both survive settling', async () => {
    await agentWriteMd(server.port, '# Base\n\nSeed content.', {
      documentPath: clientA.documentPath,
    });
    await pollUntil(() => clientA.ytext.toString().includes('Seed content.'), 5000);
    await pollUntil(() => clientB.ytext.toString().includes('Seed content.'), 5000);

    const typingInterval = setInterval(() => markUserTyping(), 50);
    markUserTyping();

    appendParagraphToFragment(clientA, 'CLIENT-A-LOCAL-TYPING');

    clientB.doc.transact(() => {
      clientB.ytext.insert(clientB.ytext.length, '\n\nCLIENT-B-REMOTE-SOURCE\n');
    }, 'user-edit');

    await wait(800);
    clearInterval(typingInterval);
    await pollUntil(() => clientA.ytext.toString().includes('CLIENT-B-REMOTE-SOURCE'), 5000);

    expect(clientA.ytext.toString()).toContain('CLIENT-A-LOCAL-TYPING');
    expect(clientA.ytext.toString()).toContain('CLIENT-B-REMOTE-SOURCE');
    expect(clientB.ytext.toString()).toContain('CLIENT-A-LOCAL-TYPING');
    expect(clientB.ytext.toString()).toContain('CLIENT-B-REMOTE-SOURCE');
    assertClientsConverged(clientA, clientB);
  });
});

describe('V2: external-write convergence window', () => {
  test('agent write via API → content arrives during debounce window (R11)', async () => {
    const client = await createTestClient(server.port);
    try {
      await agentWriteMd(server.port, '# V2 Test\n\nAgent content here.', {
        documentPath: client.documentPath,
      });

      await pollUntil(() => client.ytext.toString().includes('V2 Test'), 5000);

      const textContent = normalizeMarkdown(client.ytext.toString());
      expect(textContent).toContain('V2 Test');
      expect(textContent).toContain('Agent content');

      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });
});

describe('multi-client FR-4: agent-origin Items preserved through Observer A', () => {
  test('server agent write + client user edit — both preserved, bridge holds', async () => {
    const client = await createTestClient(server.port);

    try {
      applyMarkdownToFragment(client, 'Line one.\n\nLine two.\n');
      await vi.waitFor(
        () => {
          expect(client.ytext.toString()).toContain('Line one');
        },
        { timeout: 5000 },
      );

      await agentWriteMd(server.port, 'Agent paragraph.\n', {
        documentPath: client.documentPath,
      });

      await pollUntil(() => client.ytext.toString().includes('Agent paragraph'), 5000);
      await awaitConvergedServerText(server, client);

      markUserTyping();
      const typingInterval = setInterval(() => markUserTyping(), 30);

      appendParagraphToFragment(client, 'User added this.');

      await wait(200);
      clearInterval(typingInterval);

      await vi.waitFor(
        () => {
          const finalText = client.ytext.toString();
          expect(finalText).toContain('User added this');
          expect(finalText).toContain('Agent paragraph');
        },
        { timeout: 5000 },
      );

      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });
});

describe('FR-4: server-side per-agent UM under bridge-convergence fixes', () => {
  test('agent write + user concurrent XmlFragment typing → both preserved, UM captures agent Items', async () => {
    const documentPath = `test-fr4-${crypto.randomUUID()}.md`;
    const client = await createTestClient(server.port, documentPath);
    try {
      await agentWriteMd(server.port, 'baseline paragraph.\n', { documentPath });
      await pollUntil(() => client.ytext.toString().includes('baseline'), 5000);

      applyMarkdownToFragment(client, 'baseline paragraph.\n\nuser typed here.\n');

      const agentId = `fr4-${crypto.randomUUID().slice(0, 8)}`;
      const session = await agentWriteMdSession(server, 'agent wrote after.\n', {
        documentPath,
        position: 'append',
        agentId,
      });
      await vi.waitFor(
        () => {
          expect(client.ytext.toString()).toContain('user typed here');
          expect(client.ytext.toString()).toContain('agent wrote after');
        },
        { timeout: 5000 },
      );

      const undo = await agentUndoRequest(server, { documentPath, sessionId: session });
      expect(undo.ok).toBe(true);
      expect(((await undo.json()) as { undone?: boolean }).undone).toBe(true);
      await pollUntil(() => !client.ytext.toString().includes('agent wrote after'), 5000);

      expect(client.ytext.toString()).toContain('user typed here');
      expect(client.ytext.toString()).toContain('baseline paragraph');
      assertBridgeInvariant(client.ytext, client.fragment);
    } finally {
      await client.cleanup();
    }
  });

  test.todo('a Path B merge preserves agent Items in unchanged regions');
});
