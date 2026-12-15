import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { LocalFileSync } from './file-sync.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const NO_INTERVAL_PASS_MS = 60 * 60 * 1000;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function watchedFolder(record?: (decision: string, kind: string, path: string) => void) {
  forgetNativeSubscriptions();
  onTestFinished(installWatcherClock(createManualClock()));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-skill-admission-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(folder);
  await writeFile(join(folder, 'a.md'), '# A\n');
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  await runtime.files.close();
  forgetNativeSubscriptions();
  const errors: unknown[] = [];
  const files = new LocalFileSync({
    db: runtime.project.db,
    storage: runtime.storage,
    root: await identifyRoot(folder),
    filter: runtime.project.intakeFilter,
    bindingId: runtime.project.bindingId,
    projector: new LocalProjector({
      db: runtime.project.db,
      bindingId: runtime.project.bindingId,
      folder,
      transactCanonical: runtime.storage.transactCanonical,
    }),
    ...(record === undefined ? {} : { recordWatcherDecision: record }),
    publishResident: async () => undefined,
    invalidateResident: async () => undefined,
  });
  cleanups.push(() => files.close());
  await files.start(
    (error) => {
      errors.push(error);
    },
    { safetyFloorMs: NO_INTERVAL_PASS_MS },
  );
  return {
    folder,
    files,
    errors,
    registry: runtime.storage.docRegistry,
    created: (...names: string[]) =>
      nativeSubscriptionOn(folder).deliver(
        names.map((name) => ({ path: join(folder, name), type: 'create' as const })),
      ),
  };
}

test('a skill folder created under a skill root after start is imported on its watcher event', async () => {
  const f = await watchedFolder();
  const skill = '.claude/skills/late';
  await mkdir(join(f.folder, skill, 'references'), { recursive: true });
  await writeFile(
    join(f.folder, skill, 'SKILL.md'),
    '---\nname: late\ndescription: Created after the sync started.\n---\n\n# Late\n',
  );
  await writeFile(join(f.folder, skill, 'references', 'guide.md'), '# Guide\n');

  await f.created(
    '.claude',
    '.claude/skills',
    skill,
    `${skill}/SKILL.md`,
    `${skill}/references`,
    `${skill}/references/guide.md`,
  );
  await f.files.recheckDocuments([]);

  expect(f.registry.idForPath(storedDocumentPath(`${skill}/SKILL.md`))).toBeDefined();
  expect(f.registry.idForPath(storedDocumentPath(`${skill}/references/guide.md`))).toBeDefined();
  expect(f.errors).toEqual([]);
});

test('the watcher records a new skill folder by what its sync pass does with it, not as a filter drop', async () => {
  const decisions: Array<readonly [string, string]> = [];
  const f = await watchedFolder((decision, _kind, path) => decisions.push([decision, path]));
  const skill = '.claude/skills/late';
  await mkdir(join(f.folder, skill, 'references'), { recursive: true });
  await writeFile(
    join(f.folder, skill, 'SKILL.md'),
    '---\nname: late\ndescription: Created after the sync started.\n---\n\n# Late\n',
  );
  await writeFile(join(f.folder, skill, 'references', 'guide.md'), '# Guide\n');
  await mkdir(join(f.folder, '.claude/skills/not-a-skill'));
  await writeFile(join(f.folder, '.claude/skills/not-a-skill/notes.md'), '# Notes\n');

  await f.created(
    skill,
    `${skill}/SKILL.md`,
    `${skill}/references`,
    `${skill}/references/guide.md`,
    '.claude/skills/not-a-skill/notes.md',
  );
  await f.files.recheckDocuments([]);

  const about = (name: string) =>
    decisions.filter(([, path]) => path === join(f.folder, name)).map(([decision]) => decision);
  expect(f.registry.idForPath(storedDocumentPath(`${skill}/SKILL.md`))).toBeDefined();
  expect(about(`${skill}/SKILL.md`)).toEqual(['dispatched']);
  expect(about(`${skill}/references/guide.md`)).toEqual(['dispatched']);
  expect(about('.claude/skills/not-a-skill/notes.md')).toEqual(['drop-filter-excluded']);
  expect(f.errors).toEqual([]);
});
