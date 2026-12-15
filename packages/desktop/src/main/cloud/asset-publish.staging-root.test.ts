import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATOMIC_TEMP_PATH_RE } from '@inkeep/openknowledge-core/server';
import { openContainedFile } from '@inkeep/openknowledge-daemon/containment';
import { afterEach, describe, expect, type TestContext, test, vi } from 'vitest';
import { createAssetPublisher } from './asset-publish.ts';

const log = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('../desktop-logger.ts', () => ({ getLogger: () => log }));

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const PRINCIPAL = 'principal-a';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const OTHER_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);
const MAX_PATH = 260;

const bases: string[] = [];

afterEach(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

function temporaryBase(): string {
  const base = mkdtempSync(join(tmpdir(), 'ok-staging-publish-'));
  bases.push(base);
  return base;
}

async function recordedRoot(userData: string) {
  const stagingRoots = import('@inkeep/openknowledge-daemon/staging-roots');
  await expect(stagingRoots).resolves.toBeDefined();
  const { createStagingRoots, STAGING_ROOTS_DIR } = await stagingRoots;
  const roots = createStagingRoots(join(userData, STAGING_ROOTS_DIR));
  const root = roots.locate(BRAIN, PRINCIPAL);
  roots.record(root);
  return { folder: root.folder, stagingRootsDir: STAGING_ROOTS_DIR };
}

function leftoverTemps(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) =>
    ATOMIC_TEMP_PATH_RE.test(name),
  );
}

async function containedBytes(folder: string, relPath: string): Promise<Buffer | string> {
  const opened = await openContainedFile(folder, relPath);
  if (opened.kind !== 'opened') return opened.kind;
  try {
    return await opened.handle.readFile();
  } finally {
    await opened.handle.close();
  }
}

describe('publishing into a staging root resolved the way the binding manager resolves it', () => {
  test('a user-data folder reached through a junction or directory link publishes into the folder it resolves to, and the link spelling is refused', async () => {
    const base = realpathSync(temporaryBase());
    const realUserData = join(base, 'user-data');
    mkdirSync(realUserData);
    const linkedUserData = join(base, 'user-data-link');
    symlinkSync(realUserData, linkedUserData, 'junction');
    const root = await recordedRoot(linkedUserData);
    const folder = realpathSync(root.folder);
    const publisher = createAssetPublisher();

    const published = await publisher.publish({
      folder,
      relPath: 'screens/shot.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'shot.png',
    });
    const throughLink = await publisher.publish({
      folder: root.folder,
      relPath: 'screens/other.png',
      source: { kind: 'bytes', bytes: OTHER_PNG },
      exactName: 'other.png',
    });

    expect(folder.startsWith(join(realUserData, root.stagingRootsDir))).toBe(true);
    expect(published).toMatchObject({ kind: 'published', relPath: 'screens/shot.png' });
    expect(readFileSync(join(folder, 'screens', 'shot.png'))).toEqual(PNG);
    expect(throughLink).toEqual({ kind: 'refused', reason: 'folder-missing' });
    expect(readdirSync(join(folder, 'screens'))).toEqual(['shot.png']);
    expect(await containedBytes(folder, 'screens/shot.png')).toEqual(PNG);
  });

  test('a staging root whose file paths run past MAX_PATH publishes, links a re-drop of the same bytes, walks past different bytes and leaves no temp behind', async () => {
    const userData = join(realpathSync(temporaryBase()), 'u'.repeat(70), 's'.repeat(70));
    mkdirSync(userData, { recursive: true });
    const root = await recordedRoot(userData);
    const folder = realpathSync(root.folder);
    const name = `${'n'.repeat(90)}.png`;
    const relPath = `screens/${'f'.repeat(60)}/${name}`;
    const publisher = createAssetPublisher();

    const first = await publisher.publish({
      folder,
      relPath,
      source: { kind: 'bytes', bytes: PNG },
      exactName: name,
    });
    const again = await publisher.publish({
      folder,
      relPath,
      source: { kind: 'bytes', bytes: PNG },
      exactName: name,
    });
    const different = await publisher.publish({
      folder,
      relPath,
      source: { kind: 'bytes', bytes: OTHER_PNG },
      exactName: name,
    });

    expect(join(folder, relPath).length).toBeGreaterThan(MAX_PATH);
    expect(first).toMatchObject({ kind: 'published', relPath });
    expect(again).toMatchObject({ kind: 'deduped', relPath });
    expect(different).toMatchObject({
      kind: 'published',
      relPath: relPath.replace(/\.png$/, '-1.png'),
    });
    expect(leftoverTemps(folder)).toEqual([]);
    expect(await containedBytes(folder, relPath)).toEqual(PNG);
  });

  test('a staging root spelled through an 8.3 short name publishes, and the contained read finds the bytes under the long name', async (ctx: TestContext) => {
    const shortSpelled = temporaryBase();
    const longSpelled = realpathSync.native(shortSpelled);
    const absent = realpathSync(shortSpelled) === longSpelled;
    expect(
      absent && process.platform === 'win32' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
      'GitHub-hosted Windows runners spell the temp folder with an 8.3 short name, so this leg fails instead of skipping',
    ).toBe(false);
    ctx.skip(absent, 'the temp folder on this volume has no 8.3 short-name spelling');
    const root = await recordedRoot(shortSpelled);
    const folder = realpathSync(root.folder);

    const published = await createAssetPublisher().publish({
      folder,
      relPath: 'screens/shot.png',
      source: { kind: 'bytes', bytes: PNG },
      exactName: 'shot.png',
    });

    expect(folder.startsWith(shortSpelled)).toBe(true);
    expect(published).toMatchObject({ kind: 'published', relPath: 'screens/shot.png' });
    expect(existsSync(join(realpathSync.native(folder), 'screens', 'shot.png'))).toBe(true);
    expect(await containedBytes(folder, 'screens/shot.png')).toEqual(PNG);
  });
});
