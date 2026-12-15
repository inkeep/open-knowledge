import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import type { DaemonEvent } from '@inkeep/openknowledge-daemon';
import type { AssetRoot } from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runningAsRoot } from '../../../../../test-support/capabilities.test-helper.ts';
import { restrictFilePermissions } from '../../../../../test-support/file-permissions.test-helper.ts';
import type { CloudAssetDrops } from '../state-store.ts';
import { type AssetDropRegistry, assetRemoveGate, createAssetDropRegistry } from './asset-drops.ts';
import { createAssetFileActions } from './asset-file-actions.ts';
import { createAssetPublisher } from './asset-publish.ts';
import { type AssetStatusRelay, createAssetStatusRelay } from './asset-status-relay.ts';
import { createAssetWriter } from './asset-write.ts';

const log = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('../desktop-logger.ts', () => ({ getLogger: () => log }));

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const FULL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const KEYNOTE = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00]);

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('createAssetFileActions', () => {
  let root: string;
  let folder: string;
  let revealed: string[];
  let removed: string[];

  function actions() {
    return createAssetFileActions({
      roots: () => [{ kind: 'folder', folder }],
      showItemInFolder: (absolutePath) => revealed.push(absolutePath),
      removeGate: () => ({ kind: 'drop', sha256: sha256(PNG) }),
      onRemoved: (_brainUrl, relPath) => removed.push(relPath),
    });
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-file-actions-')));
    folder = join(root, 'bound');
    mkdirSync(folder);
    revealed = [];
    removed = [];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('an image in the bound folder is revealed and then removed', async () => {
    writeFileSync(join(folder, 'photo.png'), PNG);

    await expect(
      actions().reveal(BRAIN, { kind: 'asset-reveal', relPath: 'photo.png' }),
    ).resolves.toEqual({ ok: true });
    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: 'photo.png' }),
    ).resolves.toEqual({ ok: true });

    expect(revealed).toEqual([join(folder, 'photo.png')]);
    expect(removed).toEqual(['photo.png']);
    expect(existsSync(join(folder, 'photo.png'))).toBe(false);
  });

  test('a bound folder swapped for a symlink after bind is refused as missing: nothing outside it is revealed or deleted', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'victim.png'), PNG);
    renameSync(folder, `${folder}-moved`);
    symlinkSync(elsewhere, folder);

    await expect(
      actions().reveal(BRAIN, { kind: 'asset-reveal', relPath: 'victim.png' }),
    ).resolves.toEqual({ ok: false, reason: 'folder-missing' });
    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: 'victim.png' }),
    ).resolves.toEqual({ ok: false, reason: 'folder-missing' });

    expect(existsSync(join(elsewhere, 'victim.png'))).toBe(true);
    expect(revealed).toEqual([]);
    expect(removed).toEqual([]);
  });

  test('a bound path that now resolves elsewhere through a symlinked parent is refused as missing', async () => {
    writeFileSync(join(folder, 'photo.png'), PNG);
    symlinkSync(root, join(root, 'alias'));
    folder = join(root, 'alias', 'bound');

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: 'photo.png' }),
    ).resolves.toEqual({ ok: false, reason: 'folder-missing' });
    expect(existsSync(join(root, 'bound', 'photo.png'))).toBe(true);
  });

  test('a symlinked subfolder inside the bound folder is still a path escape', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'victim.png'), PNG);
    symlinkSync(elsewhere, join(folder, 'linked'));

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: 'linked/victim.png' }),
    ).resolves.toEqual({ ok: false, reason: 'path-escape' });
    expect(existsSync(join(elsewhere, 'victim.png'))).toBe(true);
  });

  test('a bound folder that is gone is refused as missing', async () => {
    rmSync(folder, { recursive: true });

    await expect(
      actions().reveal(BRAIN, { kind: 'asset-reveal', relPath: 'photo.png' }),
    ).resolves.toEqual({ ok: false, reason: 'folder-missing' });
  });
});

describe('Remove reaches only the app’s own drops that are still uploading', () => {
  let root: string;
  let folder: string;
  let stored: CloudAssetDrops;
  let removed: string[];
  let relay: AssetStatusRelay;
  let drops: AssetDropRegistry;

  function actions() {
    return createAssetFileActions({
      roots: () => [{ kind: 'folder', folder }],
      showItemInFolder: () => {},
      removeGate: assetRemoveGate({ relay, drops }),
      onRemoved: (_brainUrl, relPath) => removed.push(relPath),
    });
  }

  async function dropThroughTheApp(name: string, bytes: Uint8Array = FULL_PNG): Promise<string> {
    const writer = createAssetWriter({
      writeRoot: () => ({ kind: 'folder', folder, projectDir: folder }),
      isBound: () => true,
      rememberAttachmentFolder: () => './',
      publisher: createAssetPublisher(),
      onWritten: (handoff) => drops.written(handoff),
    });
    const result = await writer.write(BRAIN, {
      kind: 'asset-write',
      name,
      source: { kind: 'bytes', bytes },
      target: {
        projectUrl: BRAIN,
        uploadLimits: CLOUD_UPLOAD_LIMITS,
        parentDocName: 'notes',
        linksPage: true,
      },
    });
    if (!result.ok) throw new Error(`the drop was refused: ${result.reason}`);
    return result.path;
  }

  function daemonReports(event: DaemonEvent): void {
    relay.observe(BRAIN, event);
    drops.observe(BRAIN, event);
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-remove-gate-')));
    folder = join(root, 'bound');
    mkdirSync(join(folder, 'docs'), { recursive: true });
    stored = {};
    removed = [];
    relay = createAssetStatusRelay({ windows: () => [], brainOf: () => null });
    drops = createAssetDropRegistry({
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      tracked: (brainUrl, relPath) => relay.tracked(brainUrl, relPath),
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('a settled, page-linked asset is refused and stays, while a pending drop is still removed', async () => {
    writeFileSync(join(folder, 'docs', 'logo.png'), FULL_PNG);
    const pending = await dropThroughTheApp('pending-drop.png');
    daemonReports({ kind: 'upload-status', relPath: pending, status: { kind: 'settling' } });

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: 'docs/logo.png' }),
    ).resolves.toEqual({ ok: false, reason: 'not-pending' });
    expect(existsSync(join(folder, 'docs', 'logo.png'))).toBe(true);

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: pending }),
    ).resolves.toEqual({ ok: true });
    expect(existsSync(join(folder, pending))).toBe(false);
    expect(removed).toEqual([pending]);
  });

  test.each([
    ['a Keynote deck', 'deck.key', KEYNOTE],
    ['a Markdown file past the page line', 'long.md', Buffer.alloc(512 * 1024 + 1, 0x78)],
  ])('a pending drop of %s is removed', async (_label, name, bytes) => {
    const pending = await dropThroughTheApp(name, bytes);
    daemonReports({ kind: 'upload-status', relPath: pending, status: { kind: 'settling' } });

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: pending }),
    ).resolves.toEqual({ ok: true });
    expect(existsSync(join(folder, pending))).toBe(false);
    expect(removed).toEqual([pending]);
  });

  test('a file added in Finder is refused while it uploads: the app never wrote it', async () => {
    writeFileSync(join(folder, 'docs', 'finder.png'), FULL_PNG);
    daemonReports({
      kind: 'upload-status',
      relPath: 'docs/finder.png',
      status: { kind: 'held', reason: 'too-large' },
    });

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: 'docs/finder.png' }),
    ).resolves.toEqual({ ok: false, reason: 'not-a-drop' });
    expect(existsSync(join(folder, 'docs', 'finder.png'))).toBe(true);
    expect(removed).toEqual([]);
  });

  test('re-dropping bytes that a Finder file already holds links it but does not make it removable', async () => {
    writeFileSync(join(folder, 'shot.png'), FULL_PNG);
    expect(await dropThroughTheApp('shot.png')).toBe('shot.png');
    daemonReports({ kind: 'upload-status', relPath: 'shot.png', status: { kind: 'settling' } });

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: 'shot.png' }),
    ).resolves.toEqual({ ok: false, reason: 'not-a-drop' });
    expect(existsSync(join(folder, 'shot.png'))).toBe(true);
  });

  test('a drop replaced in Finder by other bytes is refused and kept', async () => {
    const pending = await dropThroughTheApp('pending-drop.png');
    daemonReports({ kind: 'upload-status', relPath: pending, status: { kind: 'retrying' } });
    const replacement = Buffer.from(FULL_PNG);
    replacement[replacement.length - 1] ^= 0xff;
    writeFileSync(join(folder, pending), replacement);

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: pending }),
    ).resolves.toEqual({ ok: false, reason: 'not-a-drop' });
    expect(existsSync(join(folder, pending))).toBe(true);
  });

  test('a drop that settled is no longer removable and is forgotten', async () => {
    const pending = await dropThroughTheApp('pending-drop.png');
    daemonReports({
      kind: 'upload-created',
      relPath: pending,
      reservedPath: pending,
      uploadId: 'upload-1',
      deduped: false,
    });
    daemonReports({ kind: 'upload-settled', relPath: pending, finalPath: pending });

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: pending }),
    ).resolves.toEqual({ ok: false, reason: 'not-pending' });
    expect(existsSync(join(folder, pending))).toBe(true);
    expect(stored).toEqual({});
  });

  test('a failed drop is still removable after a relaunch, once the daemon reports its hold again', async () => {
    const pending = await dropThroughTheApp('pending-drop.png');
    relay = createAssetStatusRelay({ windows: () => [], brainOf: () => null });
    drops = createAssetDropRegistry({
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      tracked: (brainUrl, relPath) => relay.tracked(brainUrl, relPath),
    });

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: pending }),
    ).resolves.toEqual({ ok: false, reason: 'not-pending' });

    daemonReports({
      kind: 'upload-status',
      relPath: pending,
      status: { kind: 'held', reason: 'cloud-removed-by-member' },
    });
    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: pending }),
    ).resolves.toEqual({ ok: true });
    expect(existsSync(join(folder, pending))).toBe(false);
  });

  test('a drop moved aside by a kept-both download is removable under its sibling name', async () => {
    const pending = await dropThroughTheApp('pending-drop.png');
    const sibling = 'pending-drop.png.sync-conflict-20261005-123456-peer';
    renameSync(join(folder, pending), join(folder, sibling));
    writeFileSync(join(folder, pending), PNG);
    daemonReports({ kind: 'notice', reason: 'asset-kept-both', doc: pending, detail: sibling });
    daemonReports({ kind: 'upload-status', relPath: sibling, status: { kind: 'settling' } });
    daemonReports({ kind: 'upload-status', relPath: pending, status: { kind: 'settling' } });

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: pending }),
    ).resolves.toEqual({ ok: false, reason: 'not-a-drop' });
    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: sibling }),
    ).resolves.toEqual({ ok: true });
    expect(existsSync(join(folder, sibling))).toBe(false);
    expect(existsSync(join(folder, pending))).toBe(true);
  });

  test('a drop the app cannot read is refused as a disk failure and kept', async (ctx) => {
    ctx.skip(runningAsRoot, 'root bypasses the chmod refusal this test induces');
    const pending = await dropThroughTheApp('pending-drop.png');
    daemonReports({ kind: 'upload-status', relPath: pending, status: { kind: 'settling' } });
    const restore = restrictFilePermissions(join(folder, pending), 0o000, ['ReadData']);
    log.warn.mockClear();
    try {
      await expect(
        actions().remove(BRAIN, { kind: 'asset-remove', relPath: pending }),
      ).resolves.toEqual({ ok: false, reason: 'disk' });
    } finally {
      restore();
    }
    expect(existsSync(join(folder, pending))).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      { operation: 'hash', code: process.platform === 'win32' ? 'EPERM' : 'EACCES' },
      expect.any(String),
    );
  });

  test('a remove the disk refuses is logged with its errno code and the drop is kept', async () => {
    const pending = await dropThroughTheApp('pending-drop.png');
    daemonReports({ kind: 'upload-status', relPath: pending, status: { kind: 'settling' } });
    log.warn.mockClear();
    const busy = createAssetFileActions({
      roots: () => [{ kind: 'folder', folder }],
      showItemInFolder: () => {},
      removeGate: assetRemoveGate({ relay, drops }),
      unlink: () => {
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      },
    });

    await expect(busy.remove(BRAIN, { kind: 'asset-remove', relPath: pending })).resolves.toEqual({
      ok: false,
      reason: 'disk',
    });
    expect(existsSync(join(folder, pending))).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      { operation: 'unlink', code: 'EBUSY' },
      expect.any(String),
    );
  });
});

describe('Remove and Show in folder for a drop staged in a brain with no synced folder', () => {
  let root: string;
  let bound: string;
  let staging: string;
  let stored: CloudAssetDrops;
  let removed: [string, string][];
  let revealed: string[];
  let relay: AssetStatusRelay;
  let drops: AssetDropRegistry;
  let roots: AssetRoot[];

  function actions() {
    return createAssetFileActions({
      roots: () => roots,
      showItemInFolder: (absolutePath) => revealed.push(absolutePath),
      removeGate: assetRemoveGate({ relay, drops }),
      onRemoved: (_brainUrl, relPath, _sha256, kind) => removed.push([kind, relPath]),
    });
  }

  async function stageThroughTheApp(name: string): Promise<string> {
    const writer = createAssetWriter({
      writeRoot: () => ({ kind: 'staging', folder: staging, projectDir: staging }),
      isBound: () => false,
      rememberAttachmentFolder: () => './',
      publisher: createAssetPublisher(),
      onWritten: (handoff) => drops.written(handoff),
    });
    const result = await writer.write(BRAIN, {
      kind: 'asset-write',
      name,
      source: { kind: 'bytes', bytes: FULL_PNG },
      target: {
        projectUrl: BRAIN,
        uploadLimits: CLOUD_UPLOAD_LIMITS,
        parentDocName: 'notes',
        linksPage: true,
      },
    });
    if (!result.ok) throw new Error(`the drop was refused: ${result.reason}`);
    relay.observe(BRAIN, {
      kind: 'upload-status',
      relPath: result.path,
      status: { kind: 'waiting-for-connection' },
    });
    return result.path;
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-staged-actions-')));
    bound = join(root, 'bound');
    staging = join(root, 'staging');
    mkdirSync(bound);
    mkdirSync(staging);
    stored = {};
    removed = [];
    revealed = [];
    relay = createAssetStatusRelay({ windows: () => [], brainOf: () => null });
    drops = createAssetDropRegistry({
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      tracked: (brainUrl, relPath) => relay.tracked(brainUrl, relPath),
    });
    roots = [{ kind: 'staging', folder: staging }];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('a pending staged drop is removed from the staging folder, its removal names the staging root, and Show in folder never reveals it', async () => {
    const staged = await stageThroughTheApp('shot.png');

    await expect(
      actions().reveal(BRAIN, { kind: 'asset-reveal', relPath: staged }),
    ).resolves.toEqual({ ok: false, reason: 'not-bound' });
    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: staged }),
    ).resolves.toEqual({ ok: true });

    expect(existsSync(join(staging, staged))).toBe(false);
    expect(removed).toEqual([['staging', staged]]);
    expect(revealed).toEqual([]);
  });

  test('with a synced folder holding other bytes under the same name, Remove deletes the staged drop and leaves the synced file', async () => {
    const staged = await stageThroughTheApp('shot.png');
    writeFileSync(join(bound, staged), PNG);
    roots = [
      { kind: 'folder', folder: bound },
      { kind: 'staging', folder: staging },
    ];

    await expect(
      actions().remove(BRAIN, { kind: 'asset-remove', relPath: staged }),
    ).resolves.toEqual({ ok: true });

    expect(existsSync(join(staging, staged))).toBe(false);
    expect(existsSync(join(bound, staged))).toBe(true);
    expect(removed).toEqual([['staging', staged]]);
  });

  test('a staged drop is never revealed even when a synced folder exists beside it, and Show in folder still reveals the synced file', async () => {
    const staged = await stageThroughTheApp('shot.png');
    roots = [
      { kind: 'folder', folder: bound },
      { kind: 'staging', folder: staging },
    ];

    await expect(
      actions().reveal(BRAIN, { kind: 'asset-reveal', relPath: staged }),
    ).resolves.toEqual({ ok: false, reason: 'not-found' });
    writeFileSync(join(bound, staged), PNG);
    await expect(
      actions().reveal(BRAIN, { kind: 'asset-reveal', relPath: staged }),
    ).resolves.toEqual({ ok: true });
    expect(revealed).toEqual([join(bound, staged)]);
  });
});
