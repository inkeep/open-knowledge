import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, expect, test, vi } from 'vitest';
import { startNodeBrain } from './boot.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { localTokenResolver } from './token-resolver.ts';

const POLL = { timeout: 15_000, interval: 50 };
const NAMED_BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const NAMED_BRAIN_TOKEN = 'link-graph-token';
const BODY_READS: ReadonlySet<string> = new Set(['links/dead', 'links/backlink-counts']);

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function linksReady(host: LocalFolderHost): Promise<void> {
  await vi.waitFor(async () => {
    const graph = await fetch(`${host.url}/v1/brains/local/links/graph`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(graph.status, await graph.clone().text()).toBe(200);
  }, POLL);
}

interface GraphAnswer {
  readonly nodes: readonly {
    readonly key: string;
    readonly path?: string;
    readonly target?: string;
  }[];
  readonly links: readonly { readonly from: string; readonly to: string }[];
}

function graphLinksByName(graph: GraphAnswer): [string | undefined, string | undefined][] {
  const names = new Map(graph.nodes.map((node) => [node.key, node.path ?? node.target]));
  return graph.links.map((link) => [names.get(link.from), names.get(link.to)]);
}

async function bootFolder(
  files: Record<string, string | Uint8Array>,
  options: { readonly home?: Record<string, string>; readonly testRoutes?: boolean } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-link-graph-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const home = join(root, 'home');
  for (const [path, content] of Object.entries(options.home ?? {})) {
    await mkdir(join(home, path, '..'), { recursive: true });
    await writeFile(join(home, path), content);
  }
  const boot = () =>
    startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: home,
      ...(options.testRoutes === true ? { enableTestRoutes: true } : {}),
    });
  const host = await boot();
  hosts.push(host);
  await linksReady(host);
  const v1 = async (path: string, body?: unknown) => {
    const response = await fetch(`${host.url}/v1/brains/local/${path}`, {
      method: body === undefined ? 'GET' : BODY_READS.has(path) ? 'QUERY' : 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return response.json();
  };
  const backlinkSources = async (path: string): Promise<string[]> =>
    (await v1(`links/backlinks?path=${encodeURIComponent(path)}`)).items.map(
      (entry: { path: string }) => entry.path,
    );
  const docIdOf = async (docName: string): Promise<string> =>
    (await v1(`documents/lookup?path=${encodeURIComponent(`${docName}.md`)}`)).id;
  return { folder, home, v1, backlinkSources, docIdOf, host, boot };
}

test('a folder brain resolves page links to code files, whose own links and tags count for nothing', async () => {
  const { v1, backlinkSources } = await bootFolder({
    'notes.md': '# Notes\n\n[[src/app.ts]] and [the config](config.yaml)\n',
    'target.md': '# Target\n',
    'src/app.ts': '// [x](../target.md) [[target]] #codetag\nexport {};\n',
    'config.yaml': 'mode: on\n',
  });

  await vi.waitFor(async () => {
    expect(await backlinkSources('src/app.ts')).toEqual(['notes.md']);
  }, POLL);
  expect(await backlinkSources('config.yaml')).toEqual(['notes.md']);
  expect(await backlinkSources('target.md')).toEqual([]);
  expect((await v1('links/forward?path=notes.md')).assets).toEqual([
    expect.objectContaining({ target: 'src/app.ts', kind: 'resolved', path: 'src/app.ts' }),
    expect.objectContaining({ target: 'config.yaml', kind: 'resolved', path: 'config.yaml' }),
  ]);
  expect((await v1('links/dead', {})).items).toEqual([]);
  expect((await v1('tags')).items).toEqual([]);
});

test('a folder brain serves links and tags from the kernel', async () => {
  const { v1 } = await bootFolder({
    'alpha.md': '---\ntags: [topic/one]\n---\n# Alpha\n\nSee [[beta]] and [[missing]].\n',
    'beta.md': '# Beta Page\n\nBack to [Alpha](alpha.md). #topic/two\n',
    'loner.md': '# Loner\n',
    '.openknowledge/templates/greeting.md': '# {Title}\n',
  });

  expect(await v1('links/backlinks?path=beta.md')).toEqual({
    items: [{ id: expect.any(String), path: 'alpha.md', anchor: null, title: 'Alpha' }],
    unindexedDocuments: [],
    unindexedDocumentCount: 0,
    nextCursor: null,
  });
  expect((await v1('links/forward?path=beta.md')).items).toEqual([
    expect.objectContaining({
      kind: 'document',
      path: 'alpha.md',
      title: 'Alpha',
    }),
  ]);
  expect(await v1('links/backlink-counts', { paths: ['alpha.md', 'loner.md'] })).toEqual({
    counts: { 'alpha.md': 1, 'loner.md': 0 },
  });
  expect((await v1('links/dead', {})).items).toEqual([
    expect.objectContaining({ target: 'missing' }),
  ]);
  expect((await v1('links/orphans?mode=both')).items).toEqual([
    { id: expect.any(String), path: 'loner.md', title: 'Loner' },
  ]);
  expect(graphLinksByName(await v1('links/graph'))).toEqual(
    expect.arrayContaining([
      ['alpha.md', 'beta.md'],
      ['beta.md', 'alpha.md'],
    ]),
  );
  expect((await v1('tags')).items.map((tag: { name: string }) => tag.name)).toEqual([
    'topic',
    'topic/one',
    'topic/two',
  ]);
  expect(
    (await v1('tags/documents?name=topic')).items.map((doc: { path: string }) => doc.path),
  ).toEqual(['alpha.md', 'beta.md']);
});

test('a note created and removed outside the app joins and leaves the backlinks', async () => {
  const { folder, backlinkSources } = await bootFolder({ 'README.md': '# Readme\n' });
  expect(await backlinkSources('README.md')).toEqual([]);

  await writeFile(
    join(folder, 'added-externally.md'),
    '# Added externally\n\nThis file was created outside the app. Links to [[README]].\n',
  );
  await expect.poll(() => backlinkSources('README.md'), POLL).toEqual(['added-externally.md']);

  await rm(join(folder, 'added-externally.md'));
  await expect.poll(() => backlinkSources('README.md'), POLL).toEqual([]);
});

test('a note edited outside the app joins the backlinks when it gains a link and leaves when it drops it', async () => {
  const { folder, backlinkSources } = await bootFolder({
    'README.md': '# Readme\n',
    'journal.md': '# Journal\n\nNothing linked yet.\n',
  });
  expect(await backlinkSources('README.md')).toEqual([]);

  await writeFile(join(folder, 'journal.md'), '# Journal\n\nNow it links [[README]].\n');
  await expect.poll(() => backlinkSources('README.md'), POLL).toEqual(['journal.md']);

  await writeFile(join(folder, 'journal.md'), '# Journal\n\nThe link is gone again.\n');
  await expect.poll(() => backlinkSources('README.md'), POLL).toEqual([]);
});

test('an in-app rename keeps the renamed note in the link graph', async () => {
  const { v1, backlinkSources, docIdOf } = await bootFolder({
    'Project Alpha.md': '# Project Alpha\n\nAlpha depends on [[Project Beta]].\n',
    'Project Beta.md':
      '# Project Beta\n\nBeta depends on [[Project Alpha]]. Back to [README](README.md).\n',
    'README.md': '# Readme\n',
  });
  expect(await backlinkSources('README.md')).toEqual(['Project Beta.md']);

  await v1(`documents/${encodeURIComponent(await docIdOf('Project Beta'))}/move`, {
    path: 'Project Gamma.md',
  });

  await expect
    .poll(
      async () =>
        (await v1(`links/forward?path=${encodeURIComponent('Project Gamma.md')}`)).items.map(
          (link: { kind: string; path?: string }) =>
            `${link.kind === 'document' ? 'resolved' : link.kind}:${link.path}`,
        ),
      POLL,
    )
    .toEqual(['resolved:Project Alpha.md', 'resolved:README.md']);
  expect(await backlinkSources('README.md')).toEqual(['Project Gamma.md']);
  expect(await backlinkSources('Project Gamma.md')).toEqual(['Project Alpha.md']);
  expect(await backlinkSources('Project Alpha.md')).toEqual(['Project Gamma.md']);
});

test('a document created at an ignored path is an orphan in the link answers, as it is a page in the listing', async () => {
  const { v1 } = await bootFolder({ '.gitignore': 'drafts/\n' });

  await v1('documents', { path: 'drafts/secret.md', content: '' });
  await v1('documents', { path: 'visible.md', content: '' });

  await expect
    .poll(
      async () =>
        (await v1('links/orphans?mode=both')).items.map((orphan: { path: string }) => orphan.path),
      POLL,
    )
    .toEqual(['drafts/secret.md', 'visible.md']);
  expect(
    (await v1('files?recursive=true&kind=document')).items.map(
      (entry: { path: string }) => entry.path,
    ),
  ).toContain('drafts/secret.md');
});

test('a named brain signals the link views when an editor adds a link and when a folder is created', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-link-graph-signals-'));
  roots.push(root);
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(root, 'project.sqlite'),
    brainId: NAMED_BRAIN_ID,
    principalResolver: localTokenResolver(NAMED_BRAIN_TOKEN, 'local-person'),
  });
  try {
    const v1 = async (path: string, body?: unknown) => {
      const response = await brain.fetch(
        new Request(`http://localhost/v1/brains/${NAMED_BRAIN_ID}/${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            'openknowledge-connection-type': 'cli',
            authorization: `Bearer ${NAMED_BRAIN_TOKEN}`,
            'content-type': 'application/json',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      expect(response.status, await response.clone().text()).toBeLessThan(300);
      return response.json();
    };
    await v1('documents', { path: 'alpha.md', content: '' });
    await v1('documents', { path: 'beta.md', content: '' });
    await expect
      .poll(
        async () =>
          (await v1('links/orphans?mode=both')).items
            .map((orphan: { path: string }) => orphan.path)
            .sort(),
        POLL,
      )
      .toEqual(['alpha.md', 'beta.md']);
    const signal = vi.spyOn(brain.runtime.cc1Broadcaster, 'signal');
    const signalled = () => signal.mock.calls.map(([channel]) => channel);

    const editor = await brain.runtime.hocuspocus.openDirectConnection('alpha', {});
    try {
      await editor.transact((document) => {
        const source = document.getText('source');
        source.insert(source.length, '\nSee [[beta]].\n');
      });
      await expect.poll(signalled, POLL).toEqual(expect.arrayContaining(['backlinks', 'graph']));
    } finally {
      await editor.disconnect();
    }
    expect(
      (await v1('links/backlinks?path=beta.md')).items.map((entry: { path: string }) => entry.path),
    ).toEqual(['alpha.md']);

    signal.mockClear();
    await v1('folders', { path: 'archive' });
    await expect.poll(signalled, POLL).toEqual(expect.arrayContaining(['files']));
    expect(signalled()).not.toContain('backlinks');
  } finally {
    await brain.close();
  }
}, 60_000);

const MATRIX =
  '# Local target matrix\n\n[existing file](assets/NOTICE)\n[missing file](assets/missing.pdf)\n[missing document](missing.md)\n[secret](assets/secret.txt)\n[escape](assets/escape.txt)\n';

test('the link views resolve local files the store does not catalog, keeping ignore and containment rules', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-link-graph-outside-')));
  roots.push(root);
  await writeFile(join(root, 'outside.txt'), 'outside\n');
  const { folder, v1 } = await bootFolder({
    '.gitignore': 'secret.txt\n',
    'm/assets/NOTICE': 'existing extensionless file\n',
    'm/assets/secret.txt': 'hidden\n',
    'm/matrix.md': MATRIX,
  });
  await symlink(join(root, 'outside.txt'), join(folder, 'm', 'assets', 'escape.txt'));

  const forward = async () => v1('links/forward?path=m%2Fmatrix.md');
  await expect
    .poll(async () => (await forward()).items, POLL)
    .toEqual([{ kind: 'missing_document', target: 'm/missing', anchor: null }]);
  const files = Object.fromEntries(
    (await forward()).assets.map(
      (target: { target: string; kind: string; reason?: string; path?: string }) => [
        target.target,
        target.kind === 'resolved' ? `resolved:${target.path}` : `${target.kind}:${target.reason}`,
      ],
    ),
  );
  expect(files).toEqual({
    'm/assets/NOTICE': 'resolved:m/assets/NOTICE',
    'm/assets/missing.pdf': 'missing:no_such_asset',
    'm/assets/secret.txt': 'missing:excluded',
    'm/assets/escape.txt': 'missing:no_such_asset',
  });
  expect((await v1('links/dead', {})).items.map((link: { target: string }) => link.target)).toEqual(
    ['m/missing'],
  );
});

test('a file the catalog does not track announces itself to the file listing and link views', async () => {
  const { folder, host } = await bootFolder({ 'm/matrix.md': MATRIX });
  await mkdir(join(folder, 'm', 'assets'), { recursive: true });
  const signal = vi.spyOn(host.runtime.cc1Broadcaster, 'signal');
  await writeFile(join(folder, 'm', 'assets', 'report.pdf'), '%PDF-1.4\n');
  const signals = () =>
    signal.mock.calls.map(([channel, , scope]) => ({ ch: channel, dirs: scope?.dirs }));
  await expect
    .poll(signals, POLL)
    .toEqual(
      expect.arrayContaining([
        { ch: 'files', dirs: expect.arrayContaining(['m/assets']) },
        expect.objectContaining({ ch: 'local-targets' }),
      ]),
    );
});

test('dead links and forward links follow a local file created and removed after indexing', async () => {
  const { folder, v1 } = await bootFolder({
    'm/assets/.keep': '',
    'm/matrix.md': '# Matrix\n\n[notice](assets/NOTICE)\n',
  });
  const view = async () => ({
    dead: (await v1('links/dead', {})).items.map((link: { target: string }) => link.target),
    docs: (await v1('links/forward?path=m%2Fmatrix.md')).items.map(
      (link: { kind: string; target: string }) => `${link.kind}:${link.target}`,
    ),
  });
  const missing = { dead: ['m/assets/NOTICE'], docs: ['missing_document:m/assets/NOTICE'] };
  await expect.poll(view, POLL).toEqual(missing);

  await writeFile(join(folder, 'm', 'assets', 'NOTICE'), 'arrived\n');
  await expect.poll(view, POLL).toEqual({ dead: [], docs: [] });

  await rm(join(folder, 'm', 'assets', 'NOTICE'));
  await expect.poll(view, POLL).toEqual(missing);
});

test('a link to an extensionless text document such as a Makefile is a page link with a backlink', async () => {
  const { v1, backlinkSources } = await bootFolder({
    'a/Makefile': 'all:\n\techo built\n',
    'a/page.md': '# Page\n\nRun [make](Makefile).\n',
  });
  await vi.waitFor(async () => {
    expect(await backlinkSources('a/Makefile')).toEqual(['a/page.md']);
  }, POLL);
  expect(
    (await v1('links/forward?path=a%2Fpage.md')).items.map(
      (link: { kind: string; path?: string }) => [link.kind, link.path],
    ),
  ).toEqual([['document', 'a/Makefile']]);
  expect((await v1('links/dead', {})).items).toEqual([]);
});

test('a rename while the link tables backfill is refused with nothing changed, then rewrites every referrer once the tables are ready', async () => {
  const { folder, host, v1 } = await bootFolder(
    {
      'guides/target.md': '# Target\n',
      'notes/a.md': 'see [[guides/target]]\n',
      'notes/b.md': 'see [target](../guides/target.md)\n',
    },
    { testRoutes: true },
  );
  const db = host.localBrain.project.db;
  const heads = async () =>
    new Map(
      (await host.runtime.application.documentCorpusReadService.readStoredHeads()).map((head) => [
        head.name,
        head.content,
      ]),
    );
  const rename = () =>
    fetch(`${host.url}/api/rename-path`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ kind: 'folder', fromPath: 'guides', toPath: 'handbook' }),
    });
  const before = await heads();
  await db.query(
    'INSERT INTO lg_backfill_retry (doc_id, attempts, available_at) VALUES (?, ?, ?)',
    ['held-open', 1, Number.MAX_SAFE_INTEGER],
  );

  const refused = await rename();
  expect(refused.status).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('60');
  expect(await refused.json()).toMatchObject({
    type: 'urn:openknowledge:error:links-not-ready',
    title: expect.stringContaining('the brain is still indexing its links'),
    committed: false,
  });
  expect(await heads()).toEqual(before);
  expect(await readFile(join(folder, 'notes', 'a.md'), 'utf8')).toBe('see [[guides/target]]\n');
  expect(await readFile(join(folder, 'guides', 'target.md'), 'utf8')).toBe('# Target\n');

  await db.transaction((tx) => {
    tx.query('DELETE FROM lg_backfill_retry');
  });
  const rebuilt = await fetch(`${host.url}/api/test-rescan-backlinks`, {
    headers: { 'openknowledge-connection-type': 'cli' },
    method: 'POST',
  });
  expect(rebuilt.status, await rebuilt.clone().text()).toBe(200);
  await linksReady(host);
  const renamed = await rename();
  expect(renamed.status, await renamed.clone().text()).toBe(200);
  expect(await renamed.json()).toMatchObject({
    renamed: [{ fromDocName: 'guides/target', toDocName: 'handbook/target' }],
    rewrittenDocs: [
      { docName: 'notes/a', rewrites: 1 },
      { docName: 'notes/b', rewrites: 1 },
    ],
  });
  await vi.waitFor(async () => {
    expect(await v1(`links/backlinks?path=${encodeURIComponent('handbook/target.md')}`)).toEqual({
      items: [
        { id: expect.any(String), path: 'notes/a.md', anchor: null, title: 'notes/a' },
        { id: expect.any(String), path: 'notes/b.md', anchor: null, title: 'notes/b' },
      ],
      unindexedDocuments: [],
      unindexedDocumentCount: 0,
      nextCursor: null,
    });
  }, POLL);
});

test('a folder brain written by a build with more migrations is refused on open, with nothing applied', async () => {
  const { host, boot } = await bootFolder({ 'README.md': '# Readme\n' });
  const databasePath = host.localBrain.project.db.file;
  await host.close();
  const peer = openNodeSqliteDb(databasePath);
  try {
    await peer.query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)', [
      'future',
      Number.MAX_SAFE_INTEGER,
    ]);
  } finally {
    peer.close();
  }
  await expect(boot()).rejects.toThrow('Unsupported migration history');
});

test('a folder brain answers the last links of a page parked by failed link resolution, and re-arms it at its next start', async () => {
  const { host, boot, backlinkSources, docIdOf } = await bootFolder({
    'target.md': '# Target\n',
    'source.md': '# Source\n\nSee [[target]].\n',
  });
  expect(await backlinkSources('target.md')).toEqual(['source.md']);
  const sourceId = await docIdOf('source');
  const db = host.localBrain.project.db;
  await db.transaction((tx) => {
    tx.query(
      `INSERT INTO link_resolve_queue (source_id, enqueued_at, available_at, attempts)
         SELECT id, 0, ?, ? FROM lg_doc WHERE name = 'source'`,
      [Number.MAX_SAFE_INTEGER, 8],
    );
  });
  const parked = await fetch(`${host.url}/v1/brains/local/links/backlinks?path=target.md`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(parked.status, await parked.clone().text()).toBe(200);
  expect(await parked.json()).toEqual({
    items: [{ id: sourceId, path: 'source.md', anchor: null, title: 'Source' }],
    unindexedDocuments: [{ id: sourceId, path: 'source.md' }],
    unindexedDocumentCount: 1,
    nextCursor: null,
  });
  await host.close();

  const restarted = await boot();
  hosts.push(restarted);
  await vi.waitFor(async () => {
    expect(
      (await restarted.localBrain.project.db.query('SELECT source_id FROM link_resolve_queue'))
        .rows,
    ).toEqual([]);
  }, POLL);
  const answered = await fetch(`${restarted.url}/v1/brains/local/links/backlinks?path=target.md`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(answered.status, await answered.clone().text()).toBe(200);
  expect(await answered.json()).toEqual({
    items: [{ id: sourceId, path: 'source.md', anchor: null, title: 'Source' }],
    unindexedDocuments: [],
    unindexedDocumentCount: 0,
    nextCursor: null,
  });
});

test('a folder backlinks answer names the first unindexed pages and counts the rest', async () => {
  const parked = Array.from(
    { length: 21 },
    (_, index) => `parked-${String(index).padStart(2, '0')}`,
  );
  const { host, backlinkSources } = await bootFolder({
    'target.md': '# Target\n',
    ...Object.fromEntries(parked.map((name) => [`${name}.md`, `# ${name}\n`])),
  });
  expect(await backlinkSources('target.md')).toEqual([]);
  await host.localBrain.project.db.query(
    `INSERT INTO lg_backfill_retry (doc_id, attempts, available_at)
       SELECT doc_id, 8, ? FROM lg_doc WHERE name LIKE 'parked-%'`,
    [Number.MAX_SAFE_INTEGER],
  );

  const answer = await fetch(`${host.url}/v1/brains/local/links/backlinks?path=target.md`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(answer.status, await answer.clone().text()).toBe(200);
  expect(await answer.json()).toEqual({
    items: [],
    unindexedDocuments: parked
      .slice(0, 20)
      .map((name) => ({ id: expect.any(String), path: `${name}.md` })),
    unindexedDocumentCount: 21,
    nextCursor: null,
  });
});

const STATUS_FIXTURE = {
  'hub.md': '# Hub\n\nSee [[present]], [[absent]] and [[guides]].\n',
  'present.md': '# Present\n',
  'guides/setup.md': '# Setup\n',
};

test('forward links, dead links, hubs and the graph agree on which targets resolve, are missing or are folders', async () => {
  const { v1, docIdOf } = await bootFolder(STATUS_FIXTURE);
  const hub = { id: await docIdOf('hub'), path: 'hub.md', title: 'Hub' };
  const present = { id: await docIdOf('present'), path: 'present.md', title: 'Present' };

  await expect
    .poll(async () => (await v1('links/forward?path=hub.md')).items, POLL)
    .toEqual([
      { kind: 'missing_document', target: 'absent', anchor: null },
      { kind: 'folder', target: 'guides', path: 'guides' },
      { kind: 'document', target: 'present.md', ...present, anchor: null },
    ]);

  expect((await v1('links/dead', {})).items).toEqual([{ target: 'absent', sources: [hub] }]);
  expect((await v1('links/dead', { sourcePaths: ['hub.md'] })).items).toEqual([
    { target: 'absent', sources: [hub] },
  ]);

  const byTarget = (a: { target: string }, b: { target: string }) =>
    a.target.localeCompare(b.target);
  expect([...(await v1('links/hubs?limit=100')).items].sort(byTarget)).toEqual([
    { kind: 'missing_document', target: 'absent', count: 1 },
    { kind: 'folder', target: 'guides', path: 'guides', count: 1 },
    { kind: 'document', target: 'present.md', ...present, count: 1 },
  ]);

  const graph = await v1('links/graph');
  const nodeAt = (target: string) =>
    graph.nodes.find((node: { target?: string }) => node.target === target);
  expect(nodeAt('hub.md')).toMatchObject({ kind: 'document', ...hub });
  expect(nodeAt('present.md')).toMatchObject({ kind: 'document', ...present });
  expect(nodeAt('absent')).toEqual({
    key: expect.any(String),
    kind: 'missing_document',
    target: 'absent',
  });
  expect(nodeAt('guides')).toEqual({
    key: expect.any(String),
    kind: 'folder',
    target: 'guides',
    path: 'guides',
  });
  expect(graphLinksByName(graph)).toEqual(
    expect.arrayContaining([
      ['hub.md', 'absent'],
      ['hub.md', 'guides'],
      ['hub.md', 'present.md'],
    ]),
  );
});

test('forward links, hubs and the graph name a linked MDX page and text document by their full paths, in the order and pages they had', async () => {
  const { v1 } = await bootFolder({
    'hub.md': '# Hub\n\nSee [[plan]], [[plan-b]], [[config.yaml]] and [[gone]].\n',
    'plan.mdx': '# Plan\n',
    'plan-b.md': '# Plan B\n',
    'config.yaml': 'mode: on\n',
  });
  const documentAt = async (path: string, title: string) => ({
    id: (await v1(`documents/lookup?path=${encodeURIComponent(path)}`)).id,
    path,
    title,
  });
  const plan = await documentAt('plan.mdx', 'Plan');
  const planB = await documentAt('plan-b.md', 'Plan B');
  const config = await documentAt('config.yaml', 'config.yaml');
  const forward = [
    { kind: 'document', target: 'config.yaml', ...config, anchor: null },
    { kind: 'missing_document', target: 'gone', anchor: null },
    { kind: 'document', target: 'plan.mdx', ...plan, anchor: null },
    { kind: 'document', target: 'plan-b.md', ...planB, anchor: null },
  ];

  await expect
    .poll(async () => (await v1('links/forward?path=hub.md')).items, POLL)
    .toEqual(forward);
  const first = await v1('links/forward?path=hub.md&limit=2');
  const second = await v1(
    `links/forward?path=hub.md&limit=2&cursor=${encodeURIComponent(first.nextCursor)}`,
  );
  expect([...first.items, ...second.items]).toEqual(forward);
  expect(second.nextCursor).toBeNull();

  const hubs = await v1('links/hubs?limit=100');
  expect(hubs.items).toEqual([
    { kind: 'document', target: 'config.yaml', ...config, count: 1 },
    { kind: 'missing_document', target: 'gone', count: 1 },
    { kind: 'document', target: 'plan.mdx', ...plan, count: 1 },
    { kind: 'document', target: 'plan-b.md', ...planB, count: 1 },
  ]);
  const firstHubs = await v1('links/hubs?limit=2');
  const secondHubs = await v1(
    `links/hubs?limit=2&cursor=${encodeURIComponent(firstHubs.nextCursor)}`,
  );
  expect([...firstHubs.items, ...secondHubs.items]).toEqual(hubs.items);

  const graph = await v1('links/graph');
  expect(
    graph.nodes
      .flatMap((node: { kind: string; target?: string }) =>
        node.kind === 'document' ? [node.target] : [],
      )
      .sort(),
  ).toEqual(['config.yaml', 'hub.md', 'plan-b.md', 'plan.mdx']);
});

test('backlinks and forward links answer 404 for a path naming no live document and 400 without a path', async () => {
  const { host } = await bootFolder(STATUS_FIXTURE);
  const statusOf = async (path: string) =>
    (
      await fetch(`${host.url}/v1/brains/local/${path}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status;

  for (const route of ['links/backlinks', 'links/forward']) {
    expect(await statusOf(`${route}?path=present.md`)).toBe(200);
    expect(await statusOf(`${route}?path=absent.md`)).toBe(404);
    expect(await statusOf(`${route}?path=guides`)).toBe(404);
    expect(await statusOf(route)).toBe(400);
  }
});

test("a path that only shares a document's name without its extension names no document", async () => {
  const { host, v1 } = await bootFolder({
    'guide.md': '# Guide\n\nSee [[note]].\n',
    'note.md': '# Note\n\nBack to [[guide]].\n',
    'note/child.md': '# Child\n',
  });
  const statusOf = async (path: string) =>
    (
      await fetch(`${host.url}/v1/brains/local/${path}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status;

  await expect
    .poll(async () => await v1('links/backlink-counts', { paths: ['guide.md'] }), POLL)
    .toEqual({ counts: { 'guide.md': 1 } });
  for (const route of ['links/backlinks', 'links/forward']) {
    expect(await statusOf(`${route}?path=guide.md`)).toBe(200);
    expect(await statusOf(`${route}?path=guide.mdx`)).toBe(404);
    expect(await statusOf(`${route}?path=guide`)).toBe(404);
    expect(await statusOf(`${route}?path=note`)).toBe(404);
  }
  expect(await statusOf('links/graph?path=guide.mdx&degrees=1')).toBe(404);
  expect(
    await v1('links/backlink-counts', { paths: ['guide.md', 'guide.mdx', 'guide', 'note'] }),
  ).toEqual({ counts: { 'guide.md': 1 } });
});

test('a drawing embed leaves out only its own edge, so a page link that shares its target stays a hub and a dead link', async () => {
  const { v1, docIdOf } = await bootFolder({
    'board.excalidraw': new Uint8Array([0xff, 0xfe, 0xfd]),
    'drawing.mdx': '# Drawing\n\n<Excalidraw src="board.excalidraw" />\n',
    'linker.md': '# Linker\n\nSee [Board](board.excalidraw.md).\n',
  });
  const linker = { id: await docIdOf('linker'), path: 'linker.md', title: 'Linker' };

  await expect
    .poll(async () => (await v1('links/forward?path=drawing.mdx')).items, POLL)
    .toEqual([]);
  expect((await v1('links/dead', {})).items).toEqual([
    { target: 'board.excalidraw', sources: [linker] },
  ]);
  expect((await v1('links/hubs?limit=100')).items).toEqual([
    { kind: 'missing_document', target: 'board.excalidraw', count: 1 },
  ]);
});

test('the graph answers 400 for path without degrees or degrees without path', async () => {
  const { host } = await bootFolder(STATUS_FIXTURE);
  const statusOf = async (path: string) =>
    (
      await fetch(`${host.url}/v1/brains/local/${path}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status;

  expect(await statusOf('links/graph?path=hub.md&degrees=1')).toBe(200);
  expect(await statusOf('links/graph?path=hub.md')).toBe(400);
  expect(await statusOf('links/graph?degrees=1')).toBe(400);
});

test('backlink counts are keyed by the paths sent and leave out a path naming no document', async () => {
  const { v1 } = await bootFolder(STATUS_FIXTURE);

  await expect
    .poll(
      async () =>
        await v1('links/backlink-counts', {
          paths: ['present.md', 'hub.md', 'absent.md', 'guides'],
        }),
      POLL,
    )
    .toEqual({ counts: { 'present.md': 1, 'hub.md': 0 } });
});

test('a backlink names its source by the document ID the metadata route reports and its path with the extension', async () => {
  const { v1, docIdOf } = await bootFolder(STATUS_FIXTURE);
  const hubId = await docIdOf('hub');
  expect(hubId).toEqual(expect.any(String));

  await expect
    .poll(async () => await v1('links/backlinks?path=present.md'), POLL)
    .toEqual({
      items: [{ id: hubId, path: 'hub.md', title: 'Hub', anchor: null }],
      nextCursor: null,
      unindexedDocuments: [],
      unindexedDocumentCount: 0,
    });
});
