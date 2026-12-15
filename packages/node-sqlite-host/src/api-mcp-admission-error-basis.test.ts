import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  call,
  type FolderHostSandbox,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

let sandbox: FolderHostSandbox;
let host: LocalFolderHost;

function expectAdmission(text: string, code: number, offset: number) {
  expect.soft(text).toContain(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
  expect.soft(text).toMatch(/UTF-?16/i);
  expect.soft(text).toMatch(new RegExp(`offset\\D*${offset}\\b`, 'i'));
  expect.soft(text).not.toContain('private-history');
  expect.soft(text).not.toContain('private-tail');
}

beforeAll(async () => {
  sandbox = await makeFolderHostSandbox(
    {
      '.agents/skills/open-knowledge/SKILL.md':
        '---\nname: open-knowledge\ndescription: Project\n---\nProject.\n',
      '.agents/skills/basis-skill/SKILL.md':
        '---\nname: basis-skill\ndescription: Project\n---\nProject.\n',
    },
    'ok-admission-basis-',
  );
  host = await sandbox.start();
}, 60_000);

afterAll(async () => {
  await sandbox?.close();
});

test('a full skill write names the submitted body field', async () => {
  const { status, body } = await call(host, 'PUT', 'skills/basis-new-skill', {
    frontmatter: { description: 'Basis' },
    body: 'x😀\u0000private-tail',
  });
  const text = JSON.stringify(body);
  expect(status).toBe(400);
  expectAdmission(text, 0, 3);
  expect.soft(text).toMatch(/"path":\["body"\]/);
  expect.soft(existsSync(join(sandbox.folder, '.agents', 'skills', 'basis-new-skill'))).toBe(false);
});

test('a Markdown bundle file write names the whole submitted content', async () => {
  const { status, body } = await call(host, 'POST', 'documents', {
    path: '.agents/skills/basis-skill/references/basis.md',
    content: '---\ntitle: Basis\n---\nx😀\u0000private-tail',
  });
  const text = JSON.stringify(body);
  expect(status).toBe(400);
  expectAdmission(text, 0, '---\ntitle: Basis\n---\nx😀'.length);
  expect.soft(text).toMatch(/"path":\["content"\]/);
  expect
    .soft(existsSync(join(sandbox.folder, '.agents', 'skills', 'basis-skill', 'references')))
    .toBe(false);
});
