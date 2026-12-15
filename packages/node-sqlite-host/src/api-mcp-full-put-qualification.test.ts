import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripFrontmatter } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  call,
  documentHistory,
  type FolderHostSandbox,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const historical = `private-history x😀${String.fromCharCode(0)} middle ${String.fromCharCode(31)} end.\n`;
const fullyClean = historical.replace('\u0000', '\\u0000').replace('\u001f', '\\u001F');
let sandbox: FolderHostSandbox;
let host: LocalFolderHost;

beforeAll(async () => {
  sandbox = await makeFolderHostSandbox(
    {
      '.agents/skills/qualification-clean-skill/SKILL.md': `---\nname: qualification-clean-skill\ndescription: Historical\n---\n${historical}`,
      '.agents/skills/open-knowledge/SKILL.md':
        '---\nname: open-knowledge\ndescription: Project\n---\nProject.\n',
    },
    'ok-full-put-qualification-',
  );
  host = await sandbox.start();
}, 60_000);

afterAll(async () => {
  await sandbox?.close();
});

test('fully clean full replacement of historical content succeeds byte-exact', async () => {
  const name = 'qualification-clean-skill';
  const path = join(sandbox.folder, '.agents', 'skills', name, 'SKILL.md');
  expect(readFileSync(path, 'utf8')).toContain(historical);
  const historyDoc = `.agents/skills/${name}/SKILL.md`;
  const history = await documentHistory(host, historyDoc);
  expect(history.status).toBe(200);
  const clean = await call(host, 'PUT', `skills/${name}`, {
    frontmatter: { description: 'Clean' },
    body: fullyClean,
  });
  expect(clean.status, JSON.stringify(clean.body)).toBe(200);
  expect(stripFrontmatter(readFileSync(path, 'utf8')).body).toBe(fullyClean);
  expect.soft(await documentHistory(host, historyDoc)).not.toEqual(history);
});
