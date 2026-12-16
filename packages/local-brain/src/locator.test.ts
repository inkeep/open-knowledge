import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { identifyRoot, type RootIdentity } from './inventory.ts';
import {
  adoptBrainLocatorName,
  type BrainLocator,
  brainLocatorPath,
  locatorWithConversion,
  NewerBrainLocatorError,
  parseBrainLocator,
  publishBrainLocator,
  readBrainLocator,
  readBrainLocatorSync,
  replaceBrainLocator,
  retireBrainLocator,
  UnreadableBrainMetadataError,
  UnsafeBrainMetadataError,
} from './locator.ts';

let root: RootIdentity;
let locator: BrainLocator;
beforeEach(async () => {
  root = await identifyRoot(await mkdtemp(join(tmpdir(), 'ok-project-locator-')));
  locator = { formatVersion: 1, projectId: randomUUID(), generation: randomUUID() };
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root.path, { recursive: true, force: true });
});

test('publishes only the brain locator and refuses replacement by a different identity', async () => {
  expect(await readBrainLocator(root, 2)).toBeNull();
  await publishBrainLocator(root, locator, 2);
  expect(await readBrainLocator(root, 2)).toEqual(locator);
  expect(await readdir(brainLockDir(root.path))).toEqual(['brain.json']);
  await publishBrainLocator(root, locator, 2);
  await expect(
    publishBrainLocator(root, { ...locator, projectId: randomUUID() }, 2),
  ).rejects.toThrow('different project');
  expect(await readBrainLocator(root, 2)).toEqual(locator);
});

test('corrupt and unsupported locators are not treated as missing', async () => {
  await publishBrainLocator(root, locator, 2);
  await writeFile(join(brainLockDir(root.path), 'brain.json'), '{');
  await expect(readBrainLocator(root, 2)).rejects.toThrow();
  await writeFile(
    join(brainLockDir(root.path), 'brain.json'),
    JSON.stringify({ ...locator, formatVersion: 2 }),
  );
  await expect(publishBrainLocator(root, locator, 2)).rejects.toThrow('unsupported');
});

test('metadata symlinks cannot redirect publication', async () => {
  const other = await mkdtemp(join(tmpdir(), 'ok-project-locator-outside-'));
  try {
    await mkdir(brainStateRoot(root.path), { recursive: true });
    await symlink(other, join(brainStateRoot(root.path), '.openknowledge'));
    const refusal = await publishBrainLocator(root, locator, 2).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(UnsafeBrainMetadataError);
    expect(refusal).toMatchObject({ path: join(brainStateRoot(root.path), '.openknowledge') });
    await expect(readFile(join(other, 'local/brain.json'))).rejects.toThrow();
  } finally {
    await rm(other, { recursive: true, force: true });
  }
});

test
  .skipIf(process.platform === 'win32' || process.getuid?.() === 0)
  .each(['.openknowledge', '.openknowledge/local', '.openknowledge/local/brain.json'])(
  'both readers refuse as unreadable when %s cannot be read, naming it',
  async (denied) => {
    await publishBrainLocator(root, locator, 2);
    const blocked = join(brainStateRoot(root.path), denied);
    await chmod(blocked, 0o000);
    try {
      const expected = { code: 'unreadable-brain-metadata', path: blocked };
      let syncRefusal: unknown;
      try {
        readBrainLocatorSync(root.path, 2);
      } catch (error) {
        syncRefusal = error;
      }
      expect(syncRefusal).toBeInstanceOf(UnreadableBrainMetadataError);
      expect(syncRefusal).toMatchObject(expected);
      const asyncRefusal = await readBrainLocator(root, 2).catch((error: unknown) => error);
      expect(asyncRefusal).toBeInstanceOf(UnreadableBrainMetadataError);
      expect(asyncRefusal).toMatchObject(expected);
    } finally {
      await chmod(blocked, denied.endsWith('.json') ? 0o600 : 0o700);
    }
  },
);

test('a converted locator is format 2 and exposes its conversion', async () => {
  await publishBrainLocator(root, locator, 2);
  const conversion = {
    state: 'converted' as const,
    projectUrl: 'https://openknowledge.ai/p/acme/notes',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
    at: new Date(0).toISOString(),
  };
  await writeFile(
    join(brainLockDir(root.path), 'brain.json'),
    JSON.stringify({ ...locator, formatVersion: 2, conversion }),
  );
  expect(await readBrainLocator(root, 2)).toEqual({ ...locator, formatVersion: 2, conversion });
});

test('each app keeps its own locator for the same folder, so opening it in another app never replaces or retires it', async () => {
  const cloud: BrainLocator = {
    formatVersion: 1,
    projectId: randomUUID(),
    generation: randomUUID(),
  };
  await publishBrainLocator(root, locator, 2);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  expect(await readBrainLocator(root, 2)).toBeNull();
  await publishBrainLocator(root, cloud, 2);
  expect(await readBrainLocator(root, 2)).toEqual(cloud);
  await retireBrainLocator(root, cloud, 2);
  expect(await readBrainLocator(root, 2)).toBeNull();
  vi.unstubAllEnvs();
  expect(await readBrainLocator(root, 2)).toEqual(locator);
  expect(JSON.parse(await readFile(join(brainLockDir(root.path), 'brain.json'), 'utf8'))).toEqual(
    locator,
  );
});

describe('the locator version ceiling', () => {
  const identity = { projectId: randomUUID(), generation: randomUUID() };
  const original: BrainLocator = { formatVersion: 1, ...identity };
  const conversion = {
    state: 'converting' as const,
    projectUrl: 'https://openknowledge.ai/p/acme/notes',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
    at: new Date(0).toISOString(),
  };
  const newerMessage =
    'A local brain was opened by a newer OpenKnowledge version; update OpenKnowledge to use it.';

  function refusal(value: unknown, ceiling: 2 | 3): unknown {
    try {
      parseBrainLocator(value, ceiling);
    } catch (error) {
      return error;
    }
    throw new Error('the locator parsed');
  }

  test.each([
    [{ formatVersion: 1 }, 2],
    [{ formatVersion: 1 }, 3],
    [{ formatVersion: 2, conversion }, 2],
    [{ formatVersion: 2, conversion }, 3],
    [{ formatVersion: 3 }, 3],
    [{ formatVersion: 3, conversion }, 3],
  ] as const)('%o parses under ceiling %i', (fields, ceiling) => {
    const value = { ...identity, ...fields };
    expect(parseBrainLocator(value, ceiling)).toEqual(value);
  });

  test.each([
    [3, 2],
    [4, 2],
    [4, 3],
  ] as const)('format %i above ceiling %i is a newer-release refusal', (formatVersion, ceiling) => {
    const error = refusal({ ...identity, formatVersion }, ceiling);
    expect(error).toBeInstanceOf(NewerBrainLocatorError);
    expect(error).toMatchObject({
      code: 'folder-newer-release',
      formatVersion,
      message: newerMessage,
    });
  });

  test('a newer format is refused before any other field is checked', () => {
    expect(refusal({ formatVersion: 3 }, 2)).toBeInstanceOf(NewerBrainLocatorError);
  });

  test.each([
    ['not an object', 'project'],
    ['a non-integer version above the ceiling', { ...identity, formatVersion: 3.5 }],
    ['a string version', { ...identity, formatVersion: '3' }],
    ['a missing generation', { formatVersion: 1, projectId: identity.projectId }],
    ['format 2 without a conversion', { ...identity, formatVersion: 2 }],
    [
      'format 3 with an invalid conversion',
      { ...identity, formatVersion: 3, conversion: { state: 'gone' } },
    ],
    ['format 3 with a null conversion', { ...identity, formatVersion: 3, conversion: null }],
  ])('%s is invalid, not newer', (_label, value) => {
    const error = refusal(value, 3);
    expect(error).not.toBeInstanceOf(NewerBrainLocatorError);
    expect(error).toMatchObject({ message: 'Brain locator is invalid or unsupported' });
  });

  test("adding and clearing a conversion keeps format 3, and earlier formats keep today's choice", () => {
    const converged: BrainLocator = { ...identity, formatVersion: 3 };
    const converting = locatorWithConversion(converged, conversion);
    expect(converting).toEqual({ ...identity, formatVersion: 3, conversion });
    expect(locatorWithConversion(converting, null)).toEqual({ ...identity, formatVersion: 3 });
    expect(locatorWithConversion(converting, null)).not.toHaveProperty('conversion');
    expect(locatorWithConversion(original, conversion)).toEqual({
      ...identity,
      formatVersion: 2,
      conversion,
    });
    expect(locatorWithConversion({ ...identity, formatVersion: 2, conversion }, null)).toEqual(
      original,
    );
  });

  test('a format 3 locator cannot be published or replaced under ceiling 2, and reads back under 3', async () => {
    const converged: BrainLocator = { ...identity, formatVersion: 3 };
    await expect(publishBrainLocator(root, converged, 2)).rejects.toBeInstanceOf(
      NewerBrainLocatorError,
    );
    expect(await readBrainLocator(root, 2)).toBeNull();
    await publishBrainLocator(root, original, 2);
    await expect(replaceBrainLocator(root, converged, 2)).rejects.toBeInstanceOf(
      NewerBrainLocatorError,
    );
    expect(await readBrainLocator(root, 2)).toEqual(original);
    await replaceBrainLocator(root, converged, 3);
    await expect(readBrainLocator(root, 2)).rejects.toBeInstanceOf(NewerBrainLocatorError);
    expect(await readBrainLocator(root, 3)).toEqual(converged);
  });
});

describe('the brain id a locator names', () => {
  const generation = '0c4f2d1e-5a6b-4c7d-8e9f-a0b1c2d3e4f5';

  test.each([
    ['a lowercase uuid', '6c1f7a0e-1111-4222-8333-444455556666'],
    ['a brn_ id', 'brn_01h455vb4pex5vsknk084sn02q'],
    ['an opaque id', 'Atlas_V2'],
  ])('reads %s as written', (_label, brainId) => {
    const value = { formatVersion: 1, projectId: brainId, generation };
    expect(parseBrainLocator(value, 3)).toEqual(value);
  });

  test.each(['', '.', '..', 'old/brain', 'old\\brain'])('refuses unsafe brain id %j', (brainId) => {
    expect(() =>
      parseBrainLocator({ formatVersion: 1, projectId: brainId, generation }, 3),
    ).toThrow('Brain locator is invalid or unsupported');
  });

  test('the generation stays a uuid token beside a brn_ brain id', () => {
    expect(() =>
      parseBrainLocator(
        {
          formatVersion: 1,
          projectId: 'brn_01h455vb4pex5vsknk084sn02q',
          generation: 'brn_01h455vb4pex5vsknk084sn02q',
        },
        3,
      ),
    ).toThrow('Brain locator is invalid or unsupported');
  });
});

describe('a locator an earlier version stored under the project name', () => {
  const localDir = () => brainLockDir(root.path);
  const brainFile = () => join(localDir(), 'brain.json');
  const projectFile = () => join(localDir(), 'project.json');
  const conversion = {
    state: 'converting' as const,
    projectUrl: 'https://openknowledge.ai/brains/notes',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
    at: new Date(0).toISOString(),
  };

  async function storedUnderProjectName(): Promise<string> {
    await publishBrainLocator(root, locator, 2);
    await rename(brainFile(), projectFile());
    return readFile(projectFile(), 'utf8');
  }

  test('is read, as a locator stored under the project name is', async () => {
    await publishBrainLocator(root, locator, 2);
    expect(await readBrainLocator(root, 2)).toEqual(locator);
    expect(readBrainLocatorSync(root.path, 2)).toEqual(locator);

    await rename(brainFile(), projectFile());
    expect(await readBrainLocator(root, 2)).toEqual(locator);
    expect(readBrainLocatorSync(root.path, 2)).toEqual(locator);
    expect(brainLocatorPath(root.path)).toBe(projectFile());
  });

  test('loses to brain.json when an earlier version writes it beside one', async () => {
    await publishBrainLocator(root, locator, 2);
    const earlier: BrainLocator = {
      formatVersion: 1,
      projectId: randomUUID(),
      generation: randomUUID(),
    };
    await writeFile(projectFile(), JSON.stringify(earlier));
    expect(await readBrainLocator(root, 2)).toEqual(locator);
    expect(readBrainLocatorSync(root.path, 2)).toEqual(locator);
    await expect(publishBrainLocator(root, earlier, 2)).rejects.toThrow('different project');
  });

  test('is not read in place of a brain.json that cannot be read', async () => {
    await storedUnderProjectName();
    await writeFile(brainFile(), '{');
    await expect(readBrainLocator(root, 2)).rejects.toThrow();
    expect(() => readBrainLocatorSync(root.path, 2)).toThrow();
  });

  test('is not read in place of a dangling brain.json link', async () => {
    await storedUnderProjectName();
    await symlink(join(localDir(), 'missing.json'), brainFile());
    await expect(readBrainLocator(root, 2)).rejects.toThrow('unsafe');
    expect(() => readBrainLocatorSync(root.path, 2)).toThrow('unsafe');
    expect(brainLocatorPath(root.path)).toBe(brainFile());
  });

  test('is rewritten and retired in place, and nothing is written under the brain name', async () => {
    await storedUnderProjectName();
    await publishBrainLocator(root, locator, 2);
    const converting = locatorWithConversion(locator, conversion);
    await replaceBrainLocator(root, converting, 2);
    expect(JSON.parse(await readFile(projectFile(), 'utf8'))).toEqual(converting);
    expect(await readBrainLocator(root, 2)).toEqual(converting);
    expect(existsSync(brainFile())).toBe(false);

    await retireBrainLocator(root, converting, 2);
    expect(await readBrainLocator(root, 2)).toBeNull();
    expect(await readdir(localDir())).toEqual([`project.orphaned-${locator.projectId}.json`]);
  });

  test('is renamed to brain.json with its contents when adopted', async () => {
    const stored = await storedUnderProjectName();
    await adoptBrainLocatorName(root);
    expect(await readdir(localDir())).toEqual(['brain.json']);
    expect(await readFile(brainFile(), 'utf8')).toBe(stored);
    expect(await readBrainLocator(root, 2)).toEqual(locator);
  });

  test('is left beside brain.json, both untouched, when adopted', async () => {
    const stored = await storedUnderProjectName();
    const later = `${JSON.stringify({ ...locator, generation: randomUUID() })}\n`;
    await writeFile(brainFile(), later);
    await adoptBrainLocatorName(root);
    expect(await readFile(projectFile(), 'utf8')).toBe(stored);
    expect(await readFile(brainFile(), 'utf8')).toBe(later);
  });

  test('is left in place when it is a link', async () => {
    const target = join(root.path, 'elsewhere.json');
    await writeFile(target, JSON.stringify(locator));
    await mkdir(localDir(), { recursive: true });
    await symlink(target, projectFile());
    await adoptBrainLocatorName(root);
    expect(await readdir(localDir())).toEqual(['project.json']);
    await expect(readBrainLocator(root, 2)).rejects.toThrow('unsafe');
  });
});
