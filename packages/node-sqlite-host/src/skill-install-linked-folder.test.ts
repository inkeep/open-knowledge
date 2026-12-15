import { existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

const SKILL = '---\nname: demo\ndescription: Linked folder demo.\n---\nKept where it is.\n';

let sandbox: FolderHostSandbox | undefined;

afterEach(async () => {
  await sandbox?.close();
  sandbox = undefined;
});

test('an import into a brain whose editor skills folder is a link lands in .agents/skills and leaves the link alone', async () => {
  sandbox = await makeFolderHostSandbox(
    {
      '.mcp.json': '{}\n',
      '.cursor/mcp.json': '{}\n',
      '.claude/skills/other/SKILL.md': SKILL.replace('name: demo', 'name: other'),
    },
    'ok-linked-import-',
  );
  symlinkSync('../.claude/skills', join(sandbox.folder, '.cursor/skills'), 'dir');
  const host = await sandbox.start();
  expect(await host.settleProjection(10_000)).toBe(true);

  const response = await fetch(`${host.url}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({
      source: 'acme/skills',
      skill: 'demo',
      files: [{ path: 'SKILL.md', text: SKILL }],
    }),
  });
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(201);
  expect(body).toMatchObject({
    skill: { name: 'demo', path: '.agents/skills/demo/SKILL.md' },
    outcome: 'created',
  });
  expect(body).not.toHaveProperty('warnings');
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(readlinkSync(join(sandbox.folder, '.cursor/skills'))).toBe('../.claude/skills');
  expect(readFileSync(join(sandbox.folder, '.agents/skills/demo/SKILL.md'), 'utf8')).toBe(SKILL);
  expect(existsSync(join(sandbox.folder, '.claude/skills/demo'))).toBe(false);
}, 60_000);

test('an import that replaces a skill through a link in .agents/skills answers replaced', async () => {
  const replacement = SKILL.replace('Kept where it is.', 'Replaced through the link.');
  sandbox = await makeFolderHostSandbox(
    { '.claude/skills/demo/SKILL.md': SKILL },
    'ok-linked-replace-',
  );
  mkdirSync(join(sandbox.folder, '.agents/skills'), { recursive: true });
  symlinkSync('../../.claude/skills/demo', join(sandbox.folder, '.agents/skills/demo'), 'dir');
  const host = await sandbox.start();
  expect(await host.settleProjection(10_000)).toBe(true);

  const response = await fetch(`${host.url}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({
      source: 'acme/skills',
      skill: 'demo',
      replace: true,
      files: [{ path: 'SKILL.md', text: replacement }],
    }),
  });
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ skill: { name: 'demo' }, outcome: 'replaced' });
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(readFileSync(join(sandbox.folder, '.claude/skills/demo/SKILL.md'), 'utf8')).toBe(
    replacement,
  );
}, 60_000);
