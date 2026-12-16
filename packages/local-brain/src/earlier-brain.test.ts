import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isBrainOpenRefusalCode } from '@inkeep/openknowledge-core';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { isResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { LOCATOR_VERSION_CEILING } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BrainConvertedError, markBrainConverted, markBrainConverting } from './conversion.ts';
import { conversionRecordPath, recordsDirectory } from './conversion-read.ts';
import { EarlierBrainError, earlierBrainRefusal } from './earlier-brain.ts';
import { identifyRoot } from './inventory.ts';
import {
  InvalidBrainLocatorError,
  UnreadableBrainMetadataError,
  UnsafeBrainMetadataError,
} from './locator-read.ts';
import { type OpenLocalBrain, openLocalBrain } from './open.ts';

const UNSAFE_BRAIN_ID = 'legacy/brain';

let folder: string;
let stateRoot: string;
const opened: OpenLocalBrain[] = [];

beforeEach(async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', undefined);
  folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-earlier-brain-')));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-earlier-brain-state-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const brain of opened.splice(0)) brain.close();
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

async function open(): Promise<OpenLocalBrain> {
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  opened.push(brain);
  return brain;
}

async function closeAll(): Promise<void> {
  for (const brain of opened.splice(0)) brain.close();
}

async function brainRecords(): Promise<{ readonly locator: string; readonly mapping: string }> {
  const mappings = (await readdir(join(stateRoot, 'imports'))).filter((name) =>
    name.endsWith('.json'),
  );
  expect(mappings).toHaveLength(1);
  return {
    locator: join(brainLockDir(folder), 'brain.json'),
    mapping: join(stateRoot, 'imports', mappings[0] ?? ''),
  };
}

async function nameBrain(path: string, projectId: string): Promise<void> {
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  await writeFile(path, JSON.stringify({ ...record, projectId }));
}

async function refusalOf(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => {
      throw new Error('the folder opened');
    },
    (error: unknown) => error,
  );
}

test('a folder whose brain records name a brain ID that does not validate is refused as a brain from an earlier version, and deleting the records it names adds the folder again from its files', async () => {
  await writeFile(join(folder, 'note.md'), '# Note\n');
  const earlier = await open();
  const earlierId = earlier.projectId;
  await closeAll();
  const { locator, mapping } = await brainRecords();
  await nameBrain(locator, UNSAFE_BRAIN_ID);
  await nameBrain(mapping, UNSAFE_BRAIN_ID);

  const refusal = await refusalOf(open());

  expect(refusal).toBeInstanceOf(EarlierBrainError);
  expect(refusal).toMatchObject({
    code: 'brain-from-earlier-version',
    folder,
    records: [locator, mapping],
  });
  const { code, message } = refusal as EarlierBrainError;
  expect(isBrainOpenRefusalCode(code)).toBe(true);
  expect(message).toContain('was made by an earlier version of OpenKnowledge');
  expect(message).toContain(`delete ${locator} and ${mapping}, then open the folder again`);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# Note\n');

  for (const record of [locator, mapping]) await rm(record);
  const readded = await open();

  expect(readded.projectId).not.toBe(earlierId);
  expect(isResourceId('brain', readded.projectId)).toBe(true);
  expect((await readded.db.query('SELECT name FROM docs')).rows).toEqual([{ name: 'note.md' }]);
});

test('when only the import record names a brain ID that does not validate, the refusal names only that record', async () => {
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await open();
  await closeAll();
  const { locator, mapping } = await brainRecords();
  await rm(locator);
  await nameBrain(mapping, UNSAFE_BRAIN_ID);

  const refusal = await refusalOf(open());

  expect(refusal).toMatchObject({ code: 'brain-from-earlier-version', records: [mapping] });
});

test('a brain file under its earlier name that is a symbolic link is neither read through nor named for deletion', async () => {
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await open();
  await closeAll();
  const { locator, mapping } = await brainRecords();
  await nameBrain(locator, UNSAFE_BRAIN_ID);
  await nameBrain(mapping, UNSAFE_BRAIN_ID);
  const outside = join(stateRoot, 'outside.json');
  await writeFile(outside, await readFile(locator, 'utf8'));
  await symlink(outside, join(brainLockDir(folder), 'project.json'));

  const refusal = await refusalOf(open());

  expect(refusal).toMatchObject({
    code: 'brain-from-earlier-version',
    records: [locator, mapping],
  });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a brain file under its earlier name that cannot be read refuses the open as unreadable, naming it, instead of being left out of the records to delete',
  async () => {
    await writeFile(join(folder, 'note.md'), '# Note\n');
    await open();
    await closeAll();
    const { locator, mapping } = await brainRecords();
    await nameBrain(locator, UNSAFE_BRAIN_ID);
    await nameBrain(mapping, UNSAFE_BRAIN_ID);
    const earlierName = join(brainLockDir(folder), 'project.json');
    await writeFile(earlierName, await readFile(locator, 'utf8'));
    await chmod(earlierName, 0o000);
    await expect(readFile(earlierName)).rejects.toMatchObject({ code: 'EACCES' });

    const refusal = await refusalOf(open());

    expect(refusal).toBeInstanceOf(UnreadableBrainMetadataError);
    expect(refusal).toMatchObject({ code: 'unreadable-brain-metadata', path: earlierName });
  },
);

test.skipIf(process.platform === 'win32')(
  'an import record that cannot be read for a reason other than permissions fails with that error, naming the record, instead of being left out of the records to delete',
  async () => {
    await writeFile(join(folder, 'note.md'), '# Note\n');
    await open();
    await closeAll();
    const { locator, mapping } = await brainRecords();
    await nameBrain(locator, UNSAFE_BRAIN_ID);
    const imports = join(stateRoot, 'imports');
    await rm(imports, { recursive: true });
    await symlink('imports', imports);
    const root = await identifyRoot(folder);

    let thrown: unknown;
    try {
      earlierBrainRefusal(root, stateRoot, LOCATOR_VERSION_CEILING);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ code: 'ELOOP', path: mapping });
  },
);

test('a brain record that names a valid brain ID but is damaged elsewhere keeps the invalid-record refusal and is not called a brain from an earlier version', async () => {
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await open();
  await closeAll();
  const { locator } = await brainRecords();
  const record = JSON.parse(await readFile(locator, 'utf8')) as Record<string, unknown>;
  expect(isResourceId('brain', String(record.projectId))).toBe(true);
  await writeFile(
    locator,
    JSON.stringify({ ...record, formatVersion: 2, conversion: { state: 'converting' } }),
  );

  const refusal = await refusalOf(open());

  expect(refusal).toBeInstanceOf(InvalidBrainLocatorError);
  expect(refusal).not.toBeInstanceOf(EarlierBrainError);
});

test('a brain record whose brain ID does not validate and that is damaged elsewhere keeps the invalid-record refusal and is not called a brain from an earlier version', async () => {
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await open();
  await closeAll();
  const { locator } = await brainRecords();
  const record = JSON.parse(await readFile(locator, 'utf8')) as Record<string, unknown>;
  await writeFile(
    locator,
    JSON.stringify({
      ...record,
      projectId: UNSAFE_BRAIN_ID,
      formatVersion: 2,
      conversion: { state: 'converting' },
    }),
  );

  const refusal = await refusalOf(open());

  expect(refusal).toBeInstanceOf(InvalidBrainLocatorError);
  expect(refusal).not.toBeInstanceOf(EarlierBrainError);
});

test('a folder whose brain file records a move to the Cloud keeps saying where the brain moved when the brain ID no longer validates, and names nothing to delete', async () => {
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await open();
  await closeAll();
  const projectUrl = 'https://cloud.example.com/brains/field-notes';
  await markBrainConverted(folder, {
    stateRoot,
    projectUrl,
    cloudProjectId: 'cloud-brain-1',
    attemptId: 'attempt-1',
  });
  await rm(recordsDirectory(stateRoot), { recursive: true, force: true });
  const { locator, mapping } = await brainRecords();
  await nameBrain(locator, UNSAFE_BRAIN_ID);
  await nameBrain(mapping, UNSAFE_BRAIN_ID);

  const refusal = await refusalOf(open());

  expect(refusal).toBeInstanceOf(BrainConvertedError);
  expect(refusal).toMatchObject({
    code: 'brain-converted',
    conversion: expect.objectContaining({ state: 'converted', projectUrl }),
  });
  expect(await readFile(locator, 'utf8')).toContain(projectUrl);
});

test('a folder whose brain records only an unfinished move is refused as a brain from an earlier version, naming its brain records, and deleting them adds the folder again as a new brain, since no app can finish or stop that move', async () => {
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await open();
  await closeAll();
  await markBrainConverting(folder, {
    stateRoot,
    projectUrl: 'https://cloud.example.com/brains/half-moved',
    cloudProjectId: 'cloud-brain-2',
    attemptId: 'attempt-2',
  });
  const moveRecord = conversionRecordPath(stateRoot, folder);
  const recordedMove = JSON.parse(await readFile(moveRecord, 'utf8')) as Record<string, unknown>;
  await writeFile(moveRecord, JSON.stringify({ ...recordedMove, localProjectId: UNSAFE_BRAIN_ID }));
  const { locator, mapping } = await brainRecords();
  await nameBrain(locator, UNSAFE_BRAIN_ID);
  await nameBrain(mapping, UNSAFE_BRAIN_ID);

  const refusal = await refusalOf(open());

  expect(refusal).toBeInstanceOf(EarlierBrainError);
  expect(refusal).toMatchObject({
    code: 'brain-from-earlier-version',
    records: [locator, mapping],
  });

  for (const record of [locator, mapping]) await rm(record);
  const readded = await open();

  expect(isResourceId('brain', readded.projectId)).toBe(true);
  expect((await readded.db.query('SELECT name FROM docs')).rows).toEqual([{ name: 'note.md' }]);
});

test('a metadata folder replaced by a link after the open was refused is reported as unsafe instead of naming a brain file behind the link for deletion', async () => {
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await open();
  await closeAll();
  const { locator, mapping } = await brainRecords();
  await nameBrain(locator, UNSAFE_BRAIN_ID);
  await nameBrain(mapping, UNSAFE_BRAIN_ID);
  const elsewhere = join(stateRoot, 'elsewhere');
  await mkdir(elsewhere);
  await rename(join(brainStateRoot(folder), '.openknowledge'), join(elsewhere, '.openknowledge'));
  await symlink(
    join(elsewhere, '.openknowledge'),
    join(brainStateRoot(folder), '.openknowledge'),
    'junction',
  );

  const root = await identifyRoot(folder);

  expect(() => earlierBrainRefusal(root, stateRoot, LOCATOR_VERSION_CEILING)).toThrow(
    UnsafeBrainMetadataError,
  );
});
