import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { rawRequest, writeLocalDocument } from '../../server/src/synthetic-http.test-helper.ts';
import {
  documentHistory,
  type FolderHostSandbox,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const name = 'reference-admission';
const original = '---\ntitle: Existing\n---\nExisting target.\n';
const allowed = 'Exact \t whitespace\r\nPrintable \\u0000 \\u001F 😀\u007f\u0080\u009f.\n';
const unsafe = (code: number) => `x😀${String.fromCharCode(code)}private-tail`;
const documentPathOf = (path: string) => `.agents/skills/${name}/${path}`;
let sandbox: FolderHostSandbox;
let host: LocalFolderHost;
let port: number;
let sequence = 0;
const nextPath = (extension: string) => `references/admission-${++sequence}${extension}`;
const diskPath = (path: string) => join(sandbox.folder, '.agents', 'skills', name, path);

async function patch(path: string, find: string, replace: string) {
  const located = await rawRequest(
    port,
    `/v1/brains/local/documents/content?${new URLSearchParams({ path: documentPathOf(path) })}`,
  );
  const { document } = JSON.parse(located.body) as { document: { id: string } };
  return rawRequest(port, `/v1/brains/local/documents/${document.id}/content/find-replace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ find, replace }),
  });
}

function put(path: string, content: string) {
  return writeLocalDocument(port, documentPathOf(path), content);
}

async function seed(path: string, content = original) {
  const response = await put(path, content);
  expect([200, 201], response.body).toContain(response.status);
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(readFileSync(diskPath(path), 'utf8').endsWith(content)).toBe(true);
}

function expectDetail(text: string, code: number, offset: number) {
  expect.soft(text).toContain(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
  expect.soft(text).toMatch(/UTF-?16/i);
  expect.soft(text).toMatch(new RegExp(`offset\\D*${offset}\\b`, 'i'));
  expect.soft(text.length).toBeLessThan(2048);
  expect.soft(text).not.toContain('private-tail');
}

function refusal(response: { status: number; body: string }, code: number) {
  expect.soft(response.status, response.body).toBe(400);
  const text = response.body;
  expect.soft(text).toContain(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
  expect.soft(text).toMatch(/UTF-?16/i);
  expect.soft(text).toMatch(/\bTAB\b/i);
  expect.soft(text).toMatch(/\bLF\b/i);
  expect.soft(text).toMatch(/\bCR\b/i);
  expect.soft(text).toMatch(/remove|replace/i);
  expect.soft(text).toMatch(/escap|printable/i);
  expect.soft(text).not.toMatch(/undefined/i);
  expect.soft(text).not.toContain('private-tail');
  expect.soft(text.length).toBeLessThan(2048);
  return text;
}

beforeAll(async () => {
  const skills: Record<string, string> = {};
  for (const skill of [name, 'open-knowledge'])
    skills[`.agents/skills/${skill}/SKILL.md`] =
      `---\nname: ${skill}\ndescription: Admission\n---\nGuidance.\n`;
  sandbox = await makeFolderHostSandbox(skills, 'ok-reference-admission-');
  host = await sandbox.start();
  port = host.port;
}, 60_000);

afterAll(async () => {
  await sandbox?.close();
});

describe.each(['.md', '.mdx'])(
  '%s reference content over the document write and patch',
  (extension) => {
    test.each([0, 31])(
      'refuses decoded control %i before creating or overwriting a reference',
      async (code) => {
        for (const existing of [false, true]) {
          const path = nextPath(extension);
          if (existing) await seed(path);
          const historyPath = `.agents/skills/${name}/${path}`;
          const history = await documentHistory(host, historyPath);
          expect(history.status).toBe(existing ? 200 : 404);
          const response = await put(path, unsafe(code));
          expect.soft(response.status, response.body).toBe(400);
          expect.soft(response.headers['content-type']).toContain('application/json');
          expectDetail(response.body, code, 3);
          expect.soft(existsSync(diskPath(path))).toBe(existing);
          if (existing) expect.soft(readFileSync(diskPath(path), 'utf8')).toBe(original);
          expect.soft(await documentHistory(host, historyPath)).toEqual(history);
          await seed(path, allowed);
          expect.soft(await documentHistory(host, historyPath)).not.toEqual(history);
        }
      },
    );

    test('preserves admitted bytes on disk and through the document read', async () => {
      const path = nextPath(extension);
      await seed(path, allowed);
      const response = await rawRequest(
        port,
        `/v1/brains/local/documents/content?${new URLSearchParams({ path: documentPathOf(path) })}`,
      );
      expect(response.status, response.body).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ content: allowed });
    });

    test('file write returns an actionable content-coordinate refusal without creation', async () => {
      const path = nextPath(extension);
      const text = refusal(await put(path, unsafe(0)), 0);
      expectDetail(text, 0, 3);
      expect.soft(text).toMatch(/"path":\["content"\]/);
      expect.soft(existsSync(diskPath(path))).toBe(false);
    });

    test('file patch names the replacement coordinates without mutation', async () => {
      const path = nextPath(extension);
      await seed(path);
      const text = refusal(await patch(path, 'target', unsafe(31)), 31);
      expectDetail(text, 31, 3);
      expect.soft(text).toMatch(/"path":\["replace"\]/);
      expect.soft(readFileSync(diskPath(path), 'utf8')).toBe(original);
    });

    test('file write and patch preserve admitted Markdown bytes', async () => {
      const path = nextPath(extension);
      const written = await put(path, allowed);
      expect([200, 201], written.body).toContain(written.status);
      expect(readFileSync(diskPath(path), 'utf8')).toBe(allowed);
      const edited = await patch(path, 'Exact', 'Updated');
      expect(edited.status, edited.body).toBe(200);
      expect(readFileSync(diskPath(path), 'utf8')).toBe(allowed.replace('Exact', 'Updated'));
    });
  },
);
