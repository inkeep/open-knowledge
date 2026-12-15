import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import {
  ASSET_PUBLISH_TEMP_STEM,
  atomicTempPath,
  isAssetPublishTemp,
} from '@inkeep/openknowledge-core/server';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { initContent, seedEphemeralBrainDir } from '@inkeep/openknowledge-server';
import {
  connectFetchMcpClient,
  uploadOverV1,
  v1UploadAnswer,
} from '@inkeep/openknowledge-server/testing';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

const crossDrive = vi.hoisted(() => ({
  contentRoot: undefined as string | undefined,
  copyLanded: undefined as ((path: string) => void) | undefined,
}));

function crossesIntoContent(from: string, to: string): boolean {
  const root = crossDrive.contentRoot;
  return root !== undefined && to.startsWith(`${root}${sep}`) && !from.startsWith(`${root}${sep}`);
}

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const linkSync = ((existingPath: string, newPath: string) => {
    if (crossesIntoContent(String(existingPath), String(newPath))) {
      const error = new Error('cross-device link not permitted') as NodeJS.ErrnoException;
      error.code = 'EXDEV';
      throw error;
    }
    fs.linkSync(existingPath, newPath);
  }) as typeof fs.linkSync;
  return { ...fs, default: { ...fs, linkSync }, linkSync };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fsp = await importOriginal<typeof import('node:fs/promises')>();
  const copyFile = (async (from: string, to: string, mode?: number) => {
    const landed = crossDrive.copyLanded;
    if (landed === undefined || !crossesIntoContent(String(from), String(to)))
      return fsp.copyFile(from, to, mode);
    await fsp.copyFile(from, to, mode);
    crossDrive.copyLanded = undefined;
    landed(String(to));
    return new Promise<void>(() => undefined);
  }) as typeof fsp.copyFile;
  return { ...fsp, default: { ...fsp, copyFile }, copyFile };
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const AGED_SECONDS = (Date.now() - 48 * 60 * 60 * 1000) / 1000;

const sandboxes: FolderHostSandbox[] = [];

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});
afterEach(() => vi.unstubAllEnvs());
afterEach(() => {
  crossDrive.contentRoot = undefined;
  crossDrive.copyLanded = undefined;
});

function seedAgedLookalike(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const lookalike = join(dir, atomicTempPath(ASSET_PUBLISH_TEMP_STEM));
  writeFileSync(lookalike, PNG);
  utimesSync(lookalike, AGED_SECONDS, AGED_SECONDS);
  return lookalike;
}

function seedOrphan(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const orphan = join(dir, 'upload-orphan');
  writeFileSync(orphan, 'bytes nobody finished uploading');
  return orphan;
}

async function sandbox(prefix: string): Promise<FolderHostSandbox> {
  const made = await makeFolderHostSandbox({}, prefix);
  sandboxes.push(made);
  return made;
}

describe('the folder host sweeps orphan upload tempfiles when it starts', () => {
  test('uploads and the sweep share the brain directory when the brain and content roots differ', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const split = await sandbox('ok-sweep-split-');
    const brainDir = split.folder;
    const contentDir = join(brainDir, 'docs');
    await split.write('docs/welcome.md', '# Welcome\n');
    const host = await split.start({ contentDir, brainDir });
    await host.opening;

    const { projectId: brainId } = host.localBrain.project;
    const stagingDir = join(split.root, 'state', 'brains', brainId, 'local', 'tmp');
    const checkAndRemoveEmptyStagingDirectory = () => {
      expect({
        brain: existsSync(stagingDir),
        projectFolder: existsSync(join(brainDir, '.openknowledge', 'local', 'tmp')),
        contentFolder: existsSync(join(contentDir, '.openknowledge', 'local', 'tmp')),
      }).toEqual({ brain: true, projectFolder: false, contentFolder: false });
      expect(readdirSync(stagingDir)).toEqual([]);
      rmdirSync(stagingDir);
    };

    const uploaded = v1UploadAnswer(
      await uploadOverV1(host.url, PNG, {
        target: {
          kind: 'new',
          name: 'pasted.png',
          parentDocumentPath: 'welcome.md',
          placement: 'parent_dir',
        },
      }),
    );
    expect(uploaded).toMatchObject({ status: 200, path: 'pasted.png' });
    expect(readFileSync(join(contentDir, 'pasted.png'))).toEqual(PNG);
    checkAndRemoveEmptyStagingDirectory();

    const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
    try {
      const response = await client.callTool({
        name: 'upload',
        arguments: {
          name: 'diagram.png',
          content: PNG.toString('base64'),
          size: PNG.byteLength,
          sha256: await sha256Hex(Uint8Array.from(PNG)),
          parentDocumentPath: 'welcome.md',
          placement: 'parent_dir',
        },
      });
      expect(response, JSON.stringify(response)).toMatchObject({
        structuredContent: { asset: { path: 'diagram.png' } },
      });
    } finally {
      await client.close();
    }
    expect(readFileSync(join(contentDir, 'diagram.png'))).toEqual(PNG);
    checkAndRemoveEmptyStagingDirectory();

    const bytes = new Blob([Uint8Array.from(PNG)], { type: 'image/png' });
    const put = await host.assetStore.put('stored.png', {
      kind: 'one-shot',
      stream: bytes.stream(),
      byteLength: bytes.size,
      contentType: bytes.type,
    });
    expect(put).toEqual({ ok: true });
    expect(readFileSync(join(contentDir, 'stored.png'))).toEqual(PNG);
    checkAndRemoveEmptyStagingDirectory();

    await host.close();
    const orphan = seedOrphan(stagingDir);
    await split.start({ contentDir, brainDir });

    expect(existsSync(orphan)).toBe(false);
  }, 60_000);

  test('a single-root brain on the Cloud build sweeps under the brain directory', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const single = await sandbox('ok-sweep-single-');
    vi.stubEnv('HOME', single.home);
    vi.stubEnv('USERPROFILE', single.home);
    initContent(single.folder);
    const stateRoot = join(single.home, '.openknowledge-cloud');
    const host = await single.start({ stateRoot });
    await host.opening;
    const stagingDir = join(stateRoot, 'brains', host.localBrain.project.projectId, 'local', 'tmp');
    await host.close();
    const orphan = seedOrphan(stagingDir);

    await single.start({ stateRoot });

    expect(existsSync(orphan)).toBe(false);
  }, 60_000);

  test('a file named like an upload copy that no upload of this host made keeps its bytes across a restart', async () => {
    const brain = await sandbox('ok-sweep-lookalike-');
    const page = await brain.write('Field.md', '# Field\n');
    const host = await brain.start();
    await host.opening;
    await host.close();
    const assetsDir = join(brain.folder, 'Field.assets');
    const lookalike = seedAgedLookalike(assetsDir);
    const attachment = join(assetsDir, 'photo.png');
    writeFileSync(attachment, PNG);

    const reopened = await brain.start();
    await reopened.opening;

    expect({
      lookalike: existsSync(lookalike) ? readFileSync(lookalike) : 'deleted',
      attachment: readFileSync(attachment),
      page: readFileSync(page, 'utf8'),
      assets: readdirSync(assetsDir).sort(),
    }).toEqual({
      lookalike: PNG,
      attachment: PNG,
      page: '# Field\n',
      assets: [basename(lookalike), 'photo.png'].sort(),
    });
  }, 60_000);

  test('opening one loose file keeps a file named like an upload copy beside it', async () => {
    const brain = await sandbox('ok-sweep-single-file-');
    const loose = join(brain.root, 'loose');
    mkdirSync(loose);
    writeFileSync(join(loose, 'draft.md'), '# Draft\n');
    const lookalike = seedAgedLookalike(loose);
    const session = seedEphemeralBrainDir(join(brain.root, 'ok-ephemeral-session'), loose);
    const singleFile = {
      contentDir: loose,
      brainDir: session,
      ephemeral: true,
      singleDocRelPath: 'draft.md',
    } as const;
    const host = await brain.start(singleFile);
    await host.opening;
    await host.close();

    const reopened = await brain.start(singleFile);
    await reopened.opening;

    expect({
      lookalike: existsSync(lookalike) ? readFileSync(lookalike) : 'deleted',
      draft: readFileSync(join(loose, 'draft.md'), 'utf8'),
    }).toEqual({ lookalike: PNG, draft: '# Draft\n' });
  }, 60_000);

  test('an immediate restart removes the copy an upload left beside its destination when the host stopped mid cross-drive publish, and only that copy', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const brain = await sandbox('ok-sweep-interrupted-publish-');
    const page = await brain.write('field/Field.md', '# Field\n');
    const fieldDir = join(brain.folder, 'field');
    const photo = join(fieldDir, 'photo.png');
    writeFileSync(photo, PNG);
    const host = await brain.start();
    await host.opening;

    const landed = new Promise<string>((resolve) => {
      crossDrive.copyLanded = resolve;
    });
    crossDrive.contentRoot = brain.folder;
    const bytes = new Blob([Uint8Array.from(PNG)], { type: 'image/png' });
    const storing = host.assetStore
      .put('field/pasted.png', {
        kind: 'one-shot',
        stream: bytes.stream(),
        byteLength: bytes.size,
        contentType: bytes.type,
      })
      .then(
        (outcome) => ({ outcome }),
        (error: unknown) => ({ error: String(error) }),
      );
    const first = await Promise.race([landed.then((copy) => ({ copy })), storing]);
    if (!('copy' in first))
      throw new Error(`the upload settled before its copy landed: ${JSON.stringify(first)}`);
    const { copy } = first;
    crossDrive.contentRoot = undefined;
    await host.close();

    expect({
      publishCopy: isAssetPublishTemp(basename(copy)),
      dir: dirname(copy),
      bytes: readFileSync(copy),
    }).toEqual({ publishCopy: true, dir: fieldDir, bytes: PNG });
    const lookalike = seedAgedLookalike(fieldDir);

    const reopened = await brain.start();
    await reopened.opening;

    expect({
      copy: existsSync(copy),
      lookalike: existsSync(lookalike) ? readFileSync(lookalike) : 'deleted',
      photo: readFileSync(photo),
      page: readFileSync(page, 'utf8'),
      field: readdirSync(fieldDir).sort(),
    }).toEqual({
      copy: false,
      lookalike: PNG,
      photo: PNG,
      page: '# Field\n',
      field: ['Field.md', basename(lookalike), 'photo.png'].sort(),
    });
  }, 60_000);
});
