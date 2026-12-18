import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_INTAKE_MAX_ASSET_BYTES } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { AcpRegistry, getLogger } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { newestListedVersion } from '../../server/src/storage/newest-listed-version.test-helper.ts';
import {
  createFolderAgentThreads,
  type LocalFolderBrain,
  startLocalFolderBrain,
} from './local-folder.ts';

const roots: string[] = [];
const brains: LocalFolderBrain[] = [];

afterEach(async () => {
  for (const brain of brains.splice(0)) await brain.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

async function openFolder(files: Record<string, string | Buffer>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-embeds-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const start = async () => {
    const started = await startLocalFolderBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      configHomeDir: join(root, 'home'),
      contentDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    });
    brains.push(started);
    return started;
  };
  const brain = await start();
  return { folder, project: brain, start };
}

function embedFragmentOf(document: Y.Doc) {
  const first = document.getXmlFragment('default').get(0);
  if (!(first instanceof Y.XmlElement)) return undefined;
  const props = first.getAttribute('props') as { src?: unknown } | undefined;
  return { component: first.getAttribute('componentName'), src: props?.src };
}

async function embedSource(brain: LocalFolderBrain, documentPath: string) {
  const connection = await brain.runtime.hocuspocus.openDirectConnection(documentPath);
  try {
    const document = connection.document;
    return document ? embedFragmentOf(document) : undefined;
  } finally {
    await connection.disconnect();
  }
}

async function agentEdit(
  brain: LocalFolderBrain,
  documentPath: string,
  markdown: string,
  summary: string,
) {
  return brain.runtime.application.editDocument({
    kind: 'agent-write-md',
    documentPath,
    body: { documentPath, markdown, position: 'replace' },
    agent: {
      rawAgentId: undefined,
      suppliedWriterId: undefined,
      displayName: 'Embed test',
      clientName: undefined,
      clientVersion: undefined,
      label: undefined,
      colorSeed: undefined,
    },
    actor: 'agent-embed-test',
    summary: { kind: 'value', value: summary },
    attribution: { actor: 'agent-embed-test', session: 'embed-test', summary },
  });
}

test('an agent-written wiki embed becomes an image pointing at the asset path', async () => {
  const { project: brain } = await openFolder({
    'media/pic.png': PNG,
    'journal/today.md': '# Today\n',
  });
  await brain.opening;
  expect(brain.runtime.resolveEmbed?.('pic.png', 'journal/today.md')).toBe('media/pic.png');

  await agentEdit(brain, 'journal/today.md', '![[pic.png]]\n', 'Embed the picture');

  expect(await embedSource(brain, 'journal/today.md')).toEqual({
    component: 'WikiEmbedImage',
    src: '/media/pic.png',
  });
});

test('a broken wiki embed is reported on the write response', async () => {
  const { project: brain } = await openFolder({
    'media/pic.png': PNG,
    'journal/today.md': '# Today\n',
  });
  await brain.opening;

  const broken = await agentEdit(
    brain,
    'journal/today.md',
    '![[typo.png]]\n',
    'Embed a missing picture',
  );
  expect(broken.brokenLinks).toEqual([
    expect.objectContaining({ href: 'typo.png', reason: 'no_such_asset' }),
  ]);

  const resolved = await agentEdit(
    brain,
    'journal/today.md',
    '![[pic.png]]\n',
    'Embed the picture',
  );
  expect(resolved.brokenLinks).toEqual([]);
});

test('an agent undo restores the embed pointing at the asset path', async () => {
  const { project: brain } = await openFolder({
    'media/pic.png': PNG,
    'journal/today.md': '# Today\n',
  });
  await brain.opening;

  await agentEdit(brain, 'journal/today.md', '![[pic.png]]\n', 'Embed the picture');
  expect(
    brain.runtime.application.sessionManager.hasSession('journal/today.md', 'agent-embed-test'),
  ).toBe(true);
  const session = await brain.runtime.application.sessionManager.getSession(
    'journal/today.md',
    'agent-embed-test',
  );
  session.um.stopCapturing();
  await agentEdit(brain, 'journal/today.md', '# Heading\n', 'Replace with a heading');

  const undone = await brain.runtime.application.undoDocument(
    { documentPath: 'journal/today.md', sessionId: 'agent-embed-test', steps: 1 },
    { actor: 'agent-embed-test', session: 'embed-test', summary: undefined },
  );
  expect(undone).toMatchObject({ undone: true });

  expect(await embedSource(brain, 'journal/today.md')).toEqual({
    component: 'WikiEmbedImage',
    src: '/media/pic.png',
  });
});

test('a version restore brings back the embed pointing at the asset path', async () => {
  const { project: brain } = await openFolder({
    'media/pic.png': PNG,
    'journal/today.md': '# Today\n',
  });
  await brain.opening;

  await agentEdit(brain, 'journal/today.md', '![[pic.png]]\n', 'Embed the picture');
  const version = await newestListedVersion(
    brain.runtime.application.historyStore,
    storedDocumentPath('journal/today.md'),
  );
  await agentEdit(brain, 'journal/today.md', '# Heading\n', 'Replace with a heading');
  expect(await embedSource(brain, 'journal/today.md')).toEqual({
    component: undefined,
    src: undefined,
  });

  const restored = await brain.runtime.application.rollbackDocument({
    documentPath: 'journal/today.md',
    version,
    attribution: { actor: 'agent-embed-test', session: 'restore-embed-test', summary: undefined },
  });
  expect(restored).toMatchObject({ ok: true });

  expect(await embedSource(brain, 'journal/today.md')).toEqual({
    component: 'WikiEmbedImage',
    src: '/media/pic.png',
  });
});

test('a source-mode edit re-derives the embed through the observer bridge', async () => {
  const { project: brain } = await openFolder({
    'media/pic.png': PNG,
    'journal/today.md': '# Today\n',
  });
  const connection = await brain.runtime.hocuspocus.openDirectConnection('journal/today.md');
  try {
    const document = connection.document;
    if (!document) throw new Error('Expected the connection to hold a document');
    const ytext = document.getText('source');
    document.transact(() => {
      ytext.delete(0, ytext.length);
      ytext.insert(0, '![[pic.png]]\n');
    });
    expect(ytext.toString()).toBe('![[pic.png]]\n');

    await vi.waitFor(
      () =>
        expect(embedFragmentOf(document)).toEqual({
          component: 'WikiEmbedImage',
          src: '/media/pic.png',
        }),
      { timeout: 10_000 },
    );
  } finally {
    await connection.disconnect();
  }
});

test('the embed resolver picks up an asset once the catalog ingests it', async () => {
  const { folder, project: brain } = await openFolder({ 'journal/today.md': '# Today\n' });
  expect(brain.runtime.resolveEmbed?.('later.png', 'journal/today.md')).toBeNull();

  await writeFile(join(folder, 'later.png'), PNG);
  expect(await brain.settleProjection(15_000)).toBe(true);

  expect(brain.runtime.resolveEmbed?.('later.png', 'journal/today.md')).toBe('later.png');
});

test('an embed in a file present at the first import resolves in the server fragment', async () => {
  const { project: brain } = await openFolder({
    'media/pic.png': PNG,
    'journal/today.md': '![[pic.png]]\n',
  });

  expect(await embedSource(brain, 'journal/today.md')).toEqual({
    component: 'WikiEmbedImage',
    src: '/media/pic.png',
  });
});

test('the first import resolves an embed of a file whose bytes are not an image', async () => {
  const { project: brain } = await openFolder({
    'media/pic.png': PNG,
    'media/fake.png': 'not an image',
    'journal/today.md': '![[fake.png]]\n',
  });

  expect(await embedSource(brain, 'journal/today.md')).toEqual({
    component: 'WikiEmbedImage',
    src: '/media/fake.png',
  });
});

test('the first import resolves an embed of a file past the cloud intake limit', async () => {
  const { project: brain } = await openFolder({
    'media/pic.png': PNG,
    'media/huge.png': Buffer.concat([PNG, Buffer.alloc(CLOUD_INTAKE_MAX_ASSET_BYTES)]),
    'journal/today.md': '![[huge.png]]\n',
  });

  expect(await embedSource(brain, 'journal/today.md')).toEqual({
    component: 'WikiEmbedImage',
    src: '/media/huge.png',
  });
});

test('embeds in files edited or created on disk resolve in the server fragment', async () => {
  const { folder, project: brain } = await openFolder({
    'media/pic.png': PNG,
    'journal/today.md': '# Today\n',
  });
  await brain.opening;

  await writeFile(join(folder, 'journal', 'today.md'), '![[pic.png]]\n');
  await writeFile(join(folder, 'journal', 'tomorrow.md'), '![[pic.png]]\n');
  await brain.settleProjection(15_000);

  const resolved = { component: 'WikiEmbedImage', src: '/media/pic.png' };
  await expect
    .poll(() => embedSource(brain, 'journal/today.md'), { timeout: 15_000, interval: 50 })
    .toEqual(resolved);
  await expect
    .poll(() => embedSource(brain, 'journal/tomorrow.md'), { timeout: 15_000, interval: 50 })
    .toEqual(resolved);
});

test('an embed in a file renamed and edited on disk resolves in the server fragment', async () => {
  const {
    folder,
    project: first,
    start,
  } = await openFolder({
    'media/pic.png': PNG,
    'journal/today.md': '# Today\n',
  });
  await first.close();

  await rename(join(folder, 'journal', 'today.md'), join(folder, 'journal', 'renamed.md'));
  await writeFile(join(folder, 'journal', 'renamed.md'), '![[pic.png]]\n');
  const brain = await start();
  await brain.settleProjection(15_000);

  expect(await embedSource(brain, 'journal/renamed.md')).toEqual({
    component: 'WikiEmbedImage',
    src: '/media/pic.png',
  });
});

test('an agent thread file write resolves a wiki embed to the asset path', async () => {
  const { folder, project: brain } = await openFolder({
    'media/pic.png': PNG,
    'journal/today.md': '# Today\n',
  });
  const threads = createFolderAgentThreads(
    brain,
    () => ({
      url: 'http://127.0.0.1:1',
      port: 1,
    }),
    {
      registry: new AcpRegistry({
        localDir: join(brain.lockDir, 'acp-registry'),
        log: getLogger('test'),
      }),
    },
  );
  try {
    const internal = threads as unknown as {
      opts: unknown;
      handleFsWrite: (
        options: unknown,
        record: unknown,
        path: string,
        content: string,
      ) => Promise<void>;
    };
    const fsWrite = (record: unknown, path: string, content: string) =>
      internal.handleFsWrite(internal.opts, record, path, content);
    await fsWrite(
      {
        agentSessionId: 'agent-thread',
        turn: { kind: 'idle' },
        info: { lastActivityAt: 0, agent: { id: 'codex', name: 'Codex' } },
      },
      join(folder, 'journal', 'today.md'),
      '![[pic.png]]\n',
    );

    expect(await embedSource(brain, 'journal/today.md')).toEqual({
      component: 'WikiEmbedImage',
      src: '/media/pic.png',
    });
  } finally {
    await threads.destroy();
  }
});

test('concurrent local folders route extensionless ACP writes through each brain catalog', async () => {
  const [bare, markdown] = await Promise.all([
    openFolder({ LICENSE: 'bare before\n' }),
    openFolder({ 'LICENSE.md': 'markdown before\n' }),
  ]);
  const brains = [bare, markdown];
  const threads = brains.map(({ project: brain }, index) =>
    createFolderAgentThreads(brain, () => ({ url: 'http://127.0.0.1:1', port: 1 }), {
      registry: new AcpRegistry({
        localDir: join(brain.lockDir, `acp-registry-${index}`),
        log: getLogger('test'),
      }),
    }),
  );
  try {
    await Promise.all(
      threads.map((manager, index) => {
        const target = brains[index];
        const suffix = index === 0 ? '' : '.md';
        const internal = manager as unknown as {
          opts: unknown;
          handleFsWrite: (
            options: unknown,
            record: unknown,
            path: string,
            content: string,
          ) => Promise<void>;
        };
        const fsWrite = (record: unknown, path: string, content: string) =>
          internal.handleFsWrite(internal.opts, record, path, content);
        return fsWrite(
          {
            agentSessionId: `agent-thread-${index}`,
            turn: { kind: 'idle' },
            info: { lastActivityAt: 0, agent: { id: 'codex', name: 'Codex' } },
          },
          join(target.folder, `LICENSE${suffix}`),
          `project ${index} exact\n`,
        );
      }),
    );

    for (const [index, target] of brains.entries()) {
      const suffix = index === 0 ? '' : '.md';
      const connection = await target.project.runtime.hocuspocus.openDirectConnection(
        `LICENSE${suffix}`,
      );
      try {
        await vi.waitFor(
          () =>
            expect(connection.document?.getText('source').toString()).toBe(
              `project ${index} exact\n`,
            ),
          { timeout: 5_000, interval: 25 },
        );
      } finally {
        await connection.disconnect();
      }
      await vi.waitFor(
        async () =>
          expect(await readFile(join(target.folder, `LICENSE${suffix}`), 'utf8')).toBe(
            `project ${index} exact\n`,
          ),
        { timeout: 5_000, interval: 25 },
      );
      if (index === 0) await expect(access(join(target.folder, 'LICENSE.md'))).rejects.toThrow();
    }
  } finally {
    await Promise.allSettled(threads.map((manager) => manager.destroy()));
  }
});
