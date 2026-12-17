import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import { fileActions, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const PAGE = '# Page\n\nKept through the swap.\n';
const FILE_TEXT = 'plain text in the way\n';

function placed(host: LocalFolderHost) {
  const registry = host.localBrain.storage.docRegistry;
  return {
    attachment: registry.resolveAssetPath('sub')?.path,
    folders: registry
      .folderGraph()
      .map((folder) => folder.path)
      .sort(),
    page: registry.idForPath(storedDocumentPath('sub/deeper/page.md')) !== undefined,
  };
}

const takenIn = { attachment: undefined, folders: ['', 'sub', 'sub/deeper'], page: true };

async function documentContent(host: LocalFolderHost, documentPath: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${documentPath}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

function storedNamespace(root: string) {
  const brains = join(root, 'state', 'brains');
  const stored = readdirSync(brains, { recursive: true, encoding: 'utf8' }).filter((path) =>
    path.endsWith('project.sqlite'),
  );
  expect(stored).toHaveLength(1);
  const db = new DatabaseSync(join(brains, stored[0] ?? ''), { readOnly: true });
  try {
    const names = (sql: string) =>
      (db.prepare(sql).all() as { name: string }[]).map(({ name }) => name).sort();
    return {
      attachments: names('SELECT name FROM assets WHERE deleted_at IS NULL'),
      custody: names('SELECT rel_path AS name FROM asset_custody'),
      folders: names('SELECT name FROM folders WHERE deleted_at IS NULL'),
    };
  } finally {
    db.close();
  }
}

const settles = (host: LocalFolderHost) =>
  expect(host.localBrain.files.withFilesSettled(async () => 'settled')).resolves.toBe('settled');

export function registerFolderAtAttachmentTests(): void {
  test('a folder put back where an attachment file stood is taken in on the first pass, with its page', async () => {
    const sandbox = await makeFolderHostSandbox({
      'sub/deeper/page.md': PAGE,
      'top.md': '# Top\n',
    });
    onTestFinished(() => sandbox.close());
    const { folder, root } = sandbox;
    const host = await sandbox.start();
    await host.opening;
    const { files } = host.localBrain;
    renameSync(join(folder, 'sub'), join(root, 'aside'));
    writeFileSync(join(folder, 'sub'), FILE_TEXT);
    await files.reconcile();
    expect(placed(host)).toEqual({ attachment: 'sub', folders: [''], page: false });

    await files.withFilesSettled(async () => {
      rmSync(join(folder, 'sub'));
      renameSync(join(root, 'aside'), join(folder, 'sub'));
    });

    expect(placed(host)).toEqual(takenIn);
    expect(await documentContent(host, 'sub/deeper/page')).toBe(PAGE);
    expect(readFileSync(join(folder, 'sub', 'deeper', 'page.md'), 'utf8')).toBe(PAGE);
    expect((await files.reconcile()).namespaceChanges).toEqual([]);
    await settles(host);
  });

  test('a brain closed while the file stood settles on its first pass after the folder is put back', async () => {
    const sandbox = await makeFolderHostSandbox({
      'sub/deeper/page.md': PAGE,
      'top.md': '# Top\n',
    });
    onTestFinished(() => sandbox.close());
    const { folder, root } = sandbox;
    const before = await sandbox.start();
    await before.opening;
    renameSync(join(folder, 'sub'), join(root, 'aside'));
    writeFileSync(join(folder, 'sub'), FILE_TEXT);
    await before.localBrain.files.reconcile();
    await before.close();
    rmSync(join(folder, 'sub'));
    renameSync(join(root, 'aside'), join(folder, 'sub'));
    expect(storedNamespace(root)).toEqual({ attachments: ['sub'], custody: ['sub'], folders: [] });

    const host = await sandbox.start();
    await host.opening;

    expect(placed(host)).toEqual(takenIn);
    expect(await documentContent(host, 'sub/deeper/page')).toBe(PAGE);
    expect((await host.localBrain.files.reconcile()).namespaceChanges).toEqual([]);
    await settles(host);
  });

  test('a folder made where an attachment file stood is taken in on the first pass, and the file put back later is a new attachment', async () => {
    const sandbox = await makeFolderHostSandbox({ sub: FILE_TEXT, 'top.md': '# Top\n' });
    onTestFinished(() => sandbox.close());
    const { folder, root } = sandbox;
    const host = await sandbox.start();
    await host.opening;
    const { files } = host.localBrain;
    const registry = host.localBrain.storage.docRegistry;
    const original = registry.resolveAssetPath('sub')?.assetId;
    expect(original).toBeDefined();

    await files.withFilesSettled(async () => {
      renameSync(join(folder, 'sub'), join(root, 'aside'));
      mkdirSync(join(folder, 'sub', 'deeper'), { recursive: true });
      writeFileSync(join(folder, 'sub', 'deeper', 'page.md'), PAGE);
    });

    expect(placed(host)).toEqual(takenIn);
    expect(await documentContent(host, 'sub/deeper/page')).toBe(PAGE);
    expect(registry.resolveAssetId(original ?? '')).toBeUndefined();

    rmSync(join(folder, 'sub'), { recursive: true });
    renameSync(join(root, 'aside'), join(folder, 'sub'));
    await files.reconcile();

    const comeBack = registry.resolveAssetPath('sub');
    expect({ ...placed(host), sameRecord: comeBack?.assetId === original }).toEqual({
      attachment: 'sub',
      folders: [''],
      page: false,
      sameRecord: false,
    });
    expect(readFileSync(join(folder, 'sub'), 'utf8')).toBe(FILE_TEXT);
    await settles(host);
  });

  test('attachments with no folder at their own path keep their records when a folder takes another attachment path', async () => {
    const sandbox = await makeFolderHostSandbox({
      sub: FILE_TEXT,
      report: 'report\n',
      'docs/data': 'data\n',
      'docs/page.md': '# Docs\n',
    });
    onTestFinished(() => sandbox.close());
    const { folder, root } = sandbox;
    const host = await sandbox.start();
    await host.opening;
    const { files } = host.localBrain;
    const registry = host.localBrain.storage.docRegistry;
    const recordsOf = () =>
      Object.fromEntries(
        ['report', 'docs/data'].map((path) => [path, registry.resolveAssetPath(path)?.assetId]),
      );
    const kept = recordsOf();
    expect(kept).toEqual({ report: expect.any(String), 'docs/data': expect.any(String) });

    await files.withFilesSettled(async () => {
      renameSync(join(folder, 'sub'), join(root, 'aside'));
      mkdirSync(join(folder, 'sub', 'deeper'), { recursive: true });
      writeFileSync(join(folder, 'sub', 'deeper', 'page.md'), PAGE);
      mkdirSync(join(folder, 'reports'));
      writeFileSync(join(folder, 'reports', 'page.md'), '# Reports\n');
      mkdirSync(join(folder, 'docs', 'more'));
      writeFileSync(join(folder, 'docs', 'more', 'page.md'), '# More\n');
    });

    expect(placed(host)).toEqual({
      ...takenIn,
      folders: ['', 'docs', 'docs/more', 'reports', 'sub', 'sub/deeper'],
    });
    expect(recordsOf()).toEqual(kept);
    expect(readFileSync(join(folder, 'report'), 'utf8')).toBe('report\n');
    expect(readFileSync(join(folder, 'docs', 'data'), 'utf8')).toBe('data\n');
    await settles(host);
  });

  test('an attachment the app moved to a path it has not written yet keeps its record when a folder appears there', async () => {
    const sandbox = await makeFolderHostSandbox({ old: FILE_TEXT, 'top.md': '# Top\n' });
    onTestFinished(() => sandbox.close());
    const { folder } = sandbox;
    const host = await sandbox.start({ holdPublication: (relPath) => relPath === 'sub' });
    await host.opening;
    const { files } = host.localBrain;
    const registry = host.localBrain.storage.docRegistry;
    const response = await fileActions(host).move({
      kind: 'asset',
      fromPath: 'old',
      toPath: 'sub',
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const moved = registry.resolveAssetPath('sub')?.assetId;
    expect(moved).toBeDefined();
    expect(readFileSync(join(folder, 'old'), 'utf8')).toBe(FILE_TEXT);

    mkdirSync(join(folder, 'sub', 'deeper'), { recursive: true });
    writeFileSync(join(folder, 'sub', 'deeper', 'page.md'), PAGE);
    const pass = await files.reconcile();

    expect(pass.namespaceChanges).toContain('sub');
    expect(registry.resolveAssetPath('sub')?.assetId).toBe(moved);
    expect(placed(host)).toEqual({ attachment: 'sub', folders: [''], page: false });
    expect(readFileSync(join(folder, 'old'), 'utf8')).toBe(FILE_TEXT);
  });
}
