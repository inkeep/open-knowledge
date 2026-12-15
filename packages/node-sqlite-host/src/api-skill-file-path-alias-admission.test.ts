import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { rawRequest, writeLocalDocument } from '../../server/src/synthetic-http.test-helper.ts';
import {
  type FolderHostSandbox,
  fileActions,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const SKILLS = '/v1/brains/local/skills';
let sandbox: FolderHostSandbox;
let host: LocalFolderHost;
let port: number;
let sequence = 0;

function put(name: string, path: string, content: string) {
  return writeLocalDocument(port, `.agents/skills/${name}/${path}`, content);
}

async function seedSkill() {
  const name = `alias-admission-${++sequence}`;
  const response = await rawRequest(port, `${SKILLS}/${name}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      body: 'Project instructions.\n',
      frontmatter: { name, description: 'Path admission' },
    }),
  });
  expect(response.status, response.body).toBe(201);
  return name;
}

beforeAll(async () => {
  sandbox = await makeFolderHostSandbox(
    {
      '.agents/skills/open-knowledge/SKILL.md':
        '---\nname: open-knowledge\ndescription: Project\n---\nProject.\n',
    },
    'ok-skill-path-alias-',
  );
  host = await sandbox.start();
  port = host.port;
}, 60_000);

afterAll(async () => {
  await sandbox?.close();
});

test('a skill file name ending in a slash after its Markdown suffix is refused and nothing is written', async () => {
  const name = await seedSkill();

  const refused = await put(name, 'references/notes.md/', 'Hello.\n');

  expect(refused.status, refused.body).toBe(400);
  expect(existsSync(join(sandbox.folder, '.agents', 'skills', name, 'references'))).toBe(false);
});

describe('skill text file admission', () => {
  test.each(['scripts/fixture.sh', 'references/notes.md.bak'])(
    'refuses control bytes in a text file at %s and leaves it unwritten',
    async (canonical) => {
      const name = await seedSkill();
      const response = await put(name, canonical, 'opaque\u0000\u001f\n');
      expect(response.status, response.body).toBe(400);
      expect(response.body).toContain('U+0000');
      expect(existsSync(join(sandbox.folder, '.agents', 'skills', name, canonical))).toBe(false);
    },
  );
});

describe('skill asset deletes', () => {
  test('deletes a file the brain keeps as an asset through the asset route', async () => {
    const name = await seedSkill();
    const dir = join(sandbox.folder, '.agents', 'skills', name, 'assets');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'fixture.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
    expect(await host.settleProjection(5_000)).toBe(true);
    const response = await fileActions(host).delete({
      kind: 'asset',
      path: `.agents/skills/${name}/assets/fixture.svg`,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toMatchObject({
      asset: { path: `.agents/skills/${name}/assets/fixture.svg` },
    });
    expect(await host.settleProjection(5_000)).toBe(true);
    expect.soft(existsSync(join(dir, 'fixture.svg'))).toBe(false);
  });
});

describe('skill files the brain would keep as assets, on a host with no upload service', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>\n';
  const stored = (name: string) =>
    ['logo.svg', 'logo.svg.md'].filter((leaf) =>
      existsSync(join(sandbox.folder, '.agents', 'skills', name, 'assets', leaf)),
    );

  test('a document create answers the type refusal and stores nothing', async () => {
    const name = await seedSkill();
    const response = await rawRequest(port, '/v1/brains/local/documents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: `.agents/skills/${name}/assets/logo.svg`, content: svg }),
    });
    expect(response.status, response.body).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({ code: 'DOCUMENT_TYPE_UNSUPPORTED' });
    expect(await host.settleProjection(5_000)).toBe(true);
    expect(stored(name)).toEqual([]);
  });
});
