import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { bootFolderHostRig, call, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const unsafe = `secret-prefix😀${String.fromCharCode(0, 31)}secret-suffix`;
let rig: FolderHostRig;

beforeAll(async () => {
  rig = await bootFolderHostRig();
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

test('agent writes receive a safe actionable refusal without a created file', async () => {
  const documentPath = 'admission-1';
  const { status, body } = await call(rig.host, 'POST', 'documents', {
    path: `${documentPath}.md`,
    content: unsafe,
  });
  const content = JSON.stringify(body);
  expect.soft(status).toBe(400);
  expect.soft(content).toContain('U+0000');
  expect.soft(content).toMatch(/UTF-?16/i);
  expect.soft(content).not.toContain('secret-prefix');
  expect.soft(content).not.toContain('secret-suffix');
  expect.soft(content.length).toBeLessThan(2048);
  expect.soft(existsSync(join(rig.folder, `${documentPath}.md`))).toBe(false);
});
