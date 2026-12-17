import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  bootFolderHostRig,
  call,
  deleteSkillAt,
  type FolderHostSandbox,
  onDisk,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const SKILL_MD =
  '---\nname: tidy\ndescription: Tidies notes.\n---\n# Tidy\n\nSee [the guide](guide.md).\n';
const GUIDE = '# Guide\n\nStep one.\n';
const SCRIPT = 'print("tidy")\n';

const sandboxes: FolderHostSandbox[] = [];

const livePages = (host: LocalFolderHost): string[] =>
  [...host.localBrain.storage.docRegistry.list()].sort();

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

test('a skill deleted in the app is one trash entry for 30 days that restores its pages and files', async () => {
  const rig = await bootFolderHostRig({
    '.agents/skills/tidy/SKILL.md': SKILL_MD,
    '.agents/skills/tidy/guide.md': GUIDE,
    '.agents/skills/tidy/scripts/run.py': SCRIPT,
    'kept.md': '# Kept\n',
  });
  sandboxes.push(rig);
  const { host } = rig;
  await host.opening;
  await host.localBrain.files.reconcile();
  const skillDir = join(rig.folder, '.agents/skills/tidy');
  const pagesBefore = livePages(host);
  expect(pagesBefore).toEqual([
    '.agents/skills/tidy/SKILL.md',
    '.agents/skills/tidy/guide.md',
    '.agents/skills/tidy/scripts/run.py',
    'kept.md',
  ]);

  const deleted = await deleteSkillAt(host, 'tidy', '.agents/skills/tidy');
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  expect(await onDisk(join(skillDir, 'SKILL.md'))).toBeNull();
  expect(livePages(host)).toEqual(['kept.md']);

  const listed = await call(host, 'GET', 'trash');
  expect(listed.status).toBe(200);
  const { id, kind, path, createdAt, deletedAt, expiresAt, fileCount } = deleted.body.trashEntry;
  expect({ kind, path, fileCount }).toEqual({
    kind: 'folder',
    path: '.agents/skills/tidy',
    fileCount: 3,
  });
  expect(listed.body.items).toMatchObject([
    { id, kind, path, createdAt, deletedAt, expiresAt, fileCount },
  ]);
  expect(Date.parse(expiresAt) - Date.parse(deletedAt)).toBe(30 * DAY_MS);

  const restored = await call(host, 'POST', `trash/${encodeURIComponent(id)}/restore`, {});
  expect(restored.status, JSON.stringify(restored.body)).toBe(200);
  await host.localBrain.files.reconcile();

  expect(await readFile(join(skillDir, 'SKILL.md'), 'utf8')).toBe(SKILL_MD);
  expect(await readFile(join(skillDir, 'guide.md'), 'utf8')).toBe(GUIDE);
  expect(await readFile(join(skillDir, 'scripts/run.py'), 'utf8')).toBe(SCRIPT);
  expect(livePages(host)).toEqual(pagesBefore);
  const skill = await call(host, 'GET', 'skills/tidy?includeContent=true');
  expect(skill.status, JSON.stringify(skill.body)).toBe(200);
  expect(skill.body.files[0]).toEqual({ path: 'SKILL.md', text: SKILL_MD });
  expect((await call(host, 'GET', 'trash')).body.items).toEqual([]);
}, 60_000);
