import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  call,
  documentIdOf,
  type FolderHostSandbox,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

let sandbox: FolderHostSandbox;
let host: LocalFolderHost;
let root: string;
let sequence = 0;
const nextName = () => `body-admission-${++sequence}`;
const unsafe = (code: number) => `private-prefix😀${String.fromCharCode(code)}private-tail`;

function artifactPath(name: string): string {
  return join(root, '.agents', 'skills', name, 'SKILL.md');
}

function expectControlDetail(text: string, code: number) {
  expect.soft(text).toContain(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
  expect.soft(text).toMatch(/UTF-?16/i);
  expect.soft(text.length).toBeLessThan(2048);
  expect.soft(text).not.toContain('private-prefix');
  expect.soft(text).not.toContain('private-tail');
  expect.soft(text).not.toContain(String.fromCharCode(code));
}

function expectActionableRefusal(result: { status: number; body: unknown }, code: number) {
  expect.soft(result.status).toBe(400);
  const text = JSON.stringify(result.body);
  expectControlDetail(text, code);
  expect.soft(text).not.toMatch(/undefined/i);
  expect.soft(text).toMatch(/\bTAB\b/i);
  expect.soft(text).toMatch(/\bLF\b/i);
  expect.soft(text).toMatch(/\bCR\b/i);
  expect.soft(text).toMatch(/remove|replace/i);
  expect.soft(text).toMatch(/escap|printable/i);
  return text;
}

beforeAll(async () => {
  sandbox = await makeFolderHostSandbox({}, 'ok-artifact-body-admission-');
  root = sandbox.folder;
  await sandbox.write(
    join('.agents', 'skills', 'open-knowledge', 'SKILL.md'),
    '---\nname: open-knowledge\ndescription: Project instructions\n---\nProject.\n',
  );
  await sandbox.write(
    join('.agents', 'skills', 'edit-target', 'SKILL.md'),
    '---\nname: edit-target\ndescription: Admission\n---\nExisting target.\n',
  );
  host = await sandbox.start();
}, 60_000);

afterAll(async () => {
  await sandbox?.close();
});

describe('skill body admission through the skill routes', () => {
  test('put returns the actionable control detail without creating an artifact', async () => {
    const name = nextName();
    const result = await call(host, 'PUT', `skills/${name}`, {
      frontmatter: { description: 'Admission' },
      body: unsafe(0),
    });
    const text = expectActionableRefusal(result, 0);
    expect.soft(text).toMatch(/\bbody\b|\bcontent\b/i);
    expect.soft(text).toMatch(new RegExp(`offset\\D*${'private-prefix😀'.length}\\b`, 'i'));
    expect.soft(existsSync(artifactPath(name))).toBe(false);
  });

  test('a patch returns the actionable control detail without changing the existing body', async () => {
    const name = 'edit-target';
    const original = readFileSync(artifactPath(name));
    const result = await call(
      host,
      'POST',
      `documents/${await documentIdOf(host, `.agents/skills/${name}/SKILL.md`)}/content/find-replace`,
      {
        find: 'target',
        replace: unsafe(31),
      },
    );
    const text = expectActionableRefusal(result, 31);
    expect.soft(text).toMatch(/replace/i);
    expect.soft(text).toMatch(/offset\D*16\b/i);
    expect.soft(readFileSync(artifactPath(name))).toEqual(original);
  });
});
