import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import {
  call,
  documentIdOf,
  type FolderHostSandbox,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

let sandbox: FolderHostSandbox;
let host: LocalFolderHost;
let port: number;
const skillPath = () => join(sandbox.folder, '.agents', 'skills', 'existing', 'SKILL.md');
const hiddenBundleFile = 'references/.md';
const hiddenBundleText = 'Exact\tline\r\nPrintable \\u0000 😀\u007f\u0080\u009f.\n';

beforeAll(async () => {
  sandbox = await makeFolderHostSandbox(
    {
      '.agents/skills/existing/SKILL.md':
        '---\nname: existing\ndescription: Existing\n---\nExisting target.\n',
      '.agents/skills/openknowledge/SKILL.md':
        '---\nname: openknowledge\ndescription: Project\n---\nProject.\n',
      '.agents/skills/existing/references/existing.md':
        '---\ntitle: Existing\n---\nExisting target.\n',
    },
    'ok-admission-cause-',
  );
  host = await sandbox.start();
  port = host.port;
}, 60_000);

afterAll(async () => {
  await sandbox?.close();
});

test('real skill patch admission leaves supplied replace open as the control source', async () => {
  const path = skillPath();
  const original = readFileSync(path);
  const { status, body } = await call(
    host,
    'POST',
    `documents/${await documentIdOf(host, '.agents/skills/existing/SKILL.md')}/content/find-replace`,
    {
      find: 'target',
      replace: 'x😀\u0000private-tail',
    },
  );
  const text = JSON.stringify(body);
  expect.soft(status).toBe(400);
  expect.soft(text).toContain('U+0000');
  expect.soft(text).toMatch(/UTF-?16/i);
  expect.soft(text).toMatch(/"path":\["replace"\]/);
  expect.soft(text).not.toContain('private-tail');
  expect.soft(readFileSync(path)).toEqual(original);
});

test('real file patch admission leaves supplied replace open as the control source', async () => {
  const path = join(dirname(skillPath()), 'references', 'existing.md');
  const original = readFileSync(path);
  const { status, body } = await call(
    host,
    'POST',
    `documents/${await documentIdOf(host, '.agents/skills/existing/references/existing.md')}/content/find-replace`,
    {
      find: 'target',
      replace: 'x😀\u0000private-tail',
    },
  );
  const text = JSON.stringify(body);
  expect(status).toBe(400);
  expect(text).toContain('U+0000');
  expect(text).toMatch(/UTF-?16/i);
  expect(text).toMatch(/"path":\["replace"\]/);
  expect(text).not.toContain('private-tail');
  expect(readFileSync(path)).toEqual(original);
});

test('a hidden .md bundle file is refused with a 400 before anything is written', async () => {
  const abs = join(dirname(skillPath()), hiddenBundleFile);
  const response = await rawRequest(port, '/v1/brains/local/documents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: `.agents/skills/existing/${hiddenBundleFile}`,
      content: hiddenBundleText,
    }),
  });
  expect({ status: response.status, stored: existsSync(abs) }).toEqual({
    status: 400,
    stored: false,
  });
});

test("a file write to one of OpenKnowledge's own skills is refused and writes nothing", async () => {
  const added = join(
    sandbox.folder,
    '.agents',
    'skills',
    'openknowledge',
    'references',
    'added.md',
  );
  const response = await rawRequest(port, '/v1/brains/local/documents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: '.agents/skills/openknowledge/references/added.md',
      content: 'Added.\n',
    }),
  });
  expect({
    status: response.status,
    text: response.body,
    stored: existsSync(added),
  }).toMatchObject({
    status: 400,
    text: expect.stringContaining("one of OpenKnowledge's own skills"),
    stored: false,
  });
});

test('real ordinary Markdown refusal keeps actionable advice for a submitted full file', async () => {
  const { status, body } = await call(host, 'POST', 'documents', {
    path: '.agents/skills/existing/references/ordinary.md',
    content: 'x😀\u0000private-tail',
  });
  const text = JSON.stringify(body);
  expect(status).toBe(400);
  expect(text).toContain('U+0000');
  expect(text).toMatch(/"path":\["content"\]/);
  expect(text).toMatch(/offset\D*3\b/i);
  expect(text).not.toContain('private-tail');
  expect(text).toMatch(/TAB[^.]*LF[^.]*CR/i);
  expect(text).toMatch(/remove[^.]*replace[^.]*printable escape/i);
  expect(existsSync(join(dirname(skillPath()), 'references', 'ordinary.md'))).toBe(false);
});

test('real invalid skill description returns only its actual problem title and detail', async () => {
  const description = 'x'.repeat(2048);
  const original = readFileSync(skillPath());
  const response = await rawRequest(port, '/v1/brains/local/skills/existing', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ frontmatter: { name: 'existing', description }, body: '' }),
  });
  expect(response.status, response.body).toBe(400);
  const problem = JSON.parse(response.body) as {
    message: string;
    data: { issues: Array<{ path: string[]; message: string }> };
  };
  expect(problem.data.issues).toHaveLength(1);
  const [issue] = problem.data.issues;
  expect(issue?.path).toEqual(['frontmatter', 'description']);
  expect(readFileSync(skillPath())).toEqual(original);
});
