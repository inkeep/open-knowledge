import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import { CustodyStore } from './custody-store.ts';
import { downloadDocument } from './document-download.ts';
import { createDaemonLogger } from './logger.ts';
import { StagingCopies } from './staging-copies.ts';

const disk = vi.hoisted(() => ({
  folder: '',
  closes: 0,
  timestampChanged: false,
  identityPreserved: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    const path = String(args[0]);
    if (disk.folder !== '' && path.startsWith(disk.folder) && args[1] === 'wx') {
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        const before = await handle.stat({ bigint: true });
        await close();
        await actual.utimes(path, 978307200, 978307200);
        const after = await actual.lstat(path, { bigint: true });
        disk.closes++;
        disk.timestampChanged = before.mtimeNs !== after.mtimeNs;
        disk.identityPreserved = before.dev === after.dev && before.ino === after.ino;
      });
    }
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

afterEach(() => {
  disk.folder = '';
  disk.closes = 0;
  disk.timestampChanged = false;
  disk.identityPreserved = false;
  vi.restoreAllMocks();
});

test('owned publication retains its file observation when write time settles at close', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-document-metadata-')));
  const folder = join(root, 'folder');
  mkdirSync(folder);
  const destination = join(folder, 'download.md');
  const bytes = new TextEncoder().encode('SYNTHETIC-DOCUMENT-METADATA\n');
  const workspaceId = 'metadata-workspace';
  const custody = CustodyStore.open(join(root, 'custody.db'));
  const gate = BindingSafetyGate.load({
    store: custody.safetyFor(workspaceId),
    folder,
    identity: { workspaceId, serverUrl: 'https://cloud.test/projects/metadata', principalId: null },
    logger: createDaemonLogger('metadata-safety-test', { level: 'silent' }),
  });
  gate.finishChecking();
  disk.folder = `${folder}${sep}`;
  try {
    const result = await downloadDocument(
      destination,
      bytes,
      new StagingCopies({
        custody,
        workspaceId,
        boundFolder: folder,
        logger: createDaemonLogger('document-download-metadata-test', { level: 'silent' }),
      }),
      folder,
      gate.require('local-landing'),
    );

    expect(disk.closes).toBe(1);
    expect(disk.timestampChanged).toBe(true);
    expect(disk.identityPreserved).toBe(true);
    expect(readFileSync(destination)).toEqual(Buffer.from(bytes));
    const published = lstatSync(destination, { bigint: true });
    expect(result).toEqual({
      kind: 'created',
      file: {
        fileIdentity: `${published.dev}:${published.ino}`,
        size: Number(published.size),
        mtimeNs: String(published.mtimeNs),
        ctimeNs: String(published.ctimeNs),
      },
    });
    expect(readdirSync(folder)).toEqual(['download.md']);
    expect(custody.stagingCopies(workspaceId)).toEqual([]);
  } finally {
    gate.dispose();
    custody.close();
    rmSync(root, { recursive: true, force: true });
  }
});
