import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { writeDocumentAt } from '../write-document.test-helper.ts';
import {
  agentWriteMdRequest,
  cliFetch,
  createTestServer,
  fetchBacklinks,
  fileActionResponse,
  fileActionsAt,
  pollUntil,
  type TestServer,
} from './test-harness.ts';

describe('skill bundle files via the brain skill and document routes', () => {
  let server: TestServer;

  beforeEach(async () => {
    server = await createTestServer();
  });
  afterEach(async () => {
    await server.cleanup();
  });

  const base = () => `http://127.0.0.1:${server.port}`;
  const brain = (path: string) => `${base()}/v1/brains/local/${path}`;
  const sendJson = (method: string, url: string, body?: unknown) =>
    cliFetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  async function putSkill(name: string, description: string, body: string): Promise<string> {
    const res = await sendJson('PUT', brain(`skills/${name}`), {
      frontmatter: { name, description },
      body,
    });
    if (!res.ok) throw new Error(`skill PUT failed: ${res.status} ${await res.text()}`);
    const payload = (await res.json()) as { skill: { path: string } };
    return payload.skill.path.replace(/\/SKILL\.md$/, '');
  }

  const putSkillFile = (dir: string, path: string, content: string) =>
    writeDocumentAt(`${base()}/v1/brains/local`, `${dir}/${path}`, { content, mode: 'replace' });

  const readSkillFile = (dir: string, path: string) =>
    cliFetch(brain(`documents/content?${new URLSearchParams({ path: `${dir}/${path}` })}`));

  const deleteSkillFile = async (dir: string, path: string) =>
    fileActionResponse(
      await fileActionsAt(server).delete({ kind: 'file', path: `${dir}/${path}` }),
    );

  test('a newly created skill SKILL.md is on disk before the create response resolves', async () => {
    const dir = await putSkill('fresh', 'durable on create', '# Fresh\n');
    const skillMd = resolve(server.contentDir, dir, 'SKILL.md');
    expect(existsSync(skillMd)).toBe(true);
  });

  test('a brain .md reference persists as a content doc and joins the link graph', async () => {
    const demoDir = await putSkill('demo', 'a demo skill', '# Demo\n\nSee references.\n');

    const refRes = await putSkillFile(
      demoDir,
      'references/notes.md',
      '# Notes\n\nSee [[target-doc]] for context.\n',
    );
    expect(refRes.ok).toBe(true);

    const refFile = resolve(server.contentDir, demoDir, 'references', 'notes.md');
    await pollUntil(() => existsSync(refFile));
    expect(readFileSync(refFile, 'utf-8')).toContain('[[target-doc]]');

    const target = await agentWriteMdRequest(base(), {
      docName: 'target-doc',
      markdown: '# Target\n\nBody.\n',
      position: 'replace',
    });
    expect(target.ok).toBe(true);

    await pollUntil(async () => {
      const res = await fetchBacklinks(server.port, 'target-doc.md');
      const data = (await res.json()) as { items?: Array<{ path: string }> };
      return (
        Array.isArray(data.items) &&
        data.items.some((b) => b.path === `${demoDir}/references/notes.md`)
      );
    });
  });

  const renameSkill = (fromName: string, toName: string) =>
    sendJson('POST', brain(`skills/${fromName}/move`), { toName });

  async function backlinkSources(targetPath: string): Promise<string[]> {
    const res = await fetchBacklinks(server.port, targetPath);
    const data = (await res.json()) as { items?: Array<{ path: string }> };
    return Array.isArray(data.items) ? data.items.map((b) => b.path) : [];
  }

  test('a renamed skill re-indexes its moved .md references into the link graph (no rescan)', async () => {
    const demo3Dir = await putSkill('demo3', 'a demo skill', '# Demo\n\nSee references.\n');
    const demo3Root = demo3Dir.split('/').slice(0, -1).join('/');
    const refRes = await putSkillFile(
      demo3Dir,
      'references/notes.md',
      '# Notes\n\nSee [[move-target]] for context.\n',
    );
    expect(refRes.ok).toBe(true);

    const target = await agentWriteMdRequest(base(), {
      docName: 'move-target',
      markdown: '# Target\n',
      position: 'replace',
    });
    expect(target.ok).toBe(true);

    await pollUntil(async () =>
      (await backlinkSources('move-target.md')).includes(`${demo3Dir}/references/notes.md`),
    );

    const moved = await renameSkill('demo3', 'demo3-renamed');
    expect(moved.ok).toBe(true);

    const expectedRef = `${demo3Root}/demo3-renamed/references/notes.md`;
    let lastSources: string[] = [];
    try {
      await pollUntil(async () => {
        lastSources = await backlinkSources('move-target.md');
        return lastSources.includes(expectedRef);
      }, 20_000);
    } catch (err) {
      throw new Error(
        `renamed skill's reference never re-indexed.
  skill dir   : ${demo3Dir}
  skill root  : ${demo3Root}
  expected ref: ${expectedRef}
  backlinks   : ${JSON.stringify(lastSources)}
${String(err)}`,
      );
    }
    const sources = await backlinkSources('move-target.md');
    expect(sources).toContain(expectedRef);
    expect(sources).not.toContain(`${demo3Dir}/references/notes.md`);
  }, 20000);

  test('a script round-trips through the universal per-file read (no native cat)', async () => {
    const runnerDir = await putSkill('runner', 'runs things', '# Runner\n');
    const scriptText = '#!/usr/bin/env bash\nset -euo pipefail\necho "hello from a skill script"\n';
    const put = await putSkillFile(runnerDir, 'scripts/run.sh', scriptText);
    expect(put.ok).toBe(true);

    const get = await readSkillFile(runnerDir, 'scripts/run.sh');
    expect(get.ok).toBe(true);
    const got = (await get.json()) as { content: string };
    expect(got.content).toBe(scriptText);
  });

  test('a bundle file outside references/scripts (root config.yaml) is readable', async () => {
    const cfgDir = await putSkill('cfgskill', 'has a root config', '# Cfg\n');
    const dir = resolve(server.contentDir, cfgDir);
    await pollUntil(() => existsSync(dir));
    const yaml = 'version: 1\nname: cfgskill\n';
    writeFileSync(resolve(dir, 'config.yaml'), yaml);
    await pollUntil(async () => {
      const read = await readSkillFile(cfgDir, 'config.yaml');
      return read.ok && ((await read.json()) as { content: string }).content === yaml;
    }, 15_000);

    const get = await readSkillFile(cfgDir, 'config.yaml');
    expect(get.ok).toBe(true);
    const got = (await get.json()) as { content: string };
    expect(got.content).toBe(yaml);

    const escaping = await readSkillFile(cfgDir, '../../etc/passwd');
    expect(escaping.status).toBe(400);
  });

  test('DELETE removes an in-place bundle file from the REAL dir (not a store no-op)', async () => {
    const dirRel = await putSkill('del-target', 'delete pin', '# Body\n');
    expect(dirRel.startsWith('.openknowledge/skills/')).toBe(false);
    expect((await putSkillFile(dirRel, 'references/gone.md', '# Gone\n')).status).toBe(200);
    const abs = resolve(server.contentDir, dirRel, 'references', 'gone.md');
    expect(existsSync(abs)).toBe(true);

    const del = await deleteSkillFile(dirRel, 'references/gone.md');
    expect(del.status).toBe(200);
    expect(existsSync(abs)).toBe(false);
  });

  test('rename moves an in-place .md reference (disk + doc identity), never overwrites', async () => {
    const dirRel = await putSkill('rename-target', 'rename pin', '# Body\n');
    expect((await putSkillFile(dirRel, 'references/old.md', '# Old\n')).status).toBe(200);
    expect((await putSkillFile(dirRel, 'references/taken.md', '# Taken\n')).status).toBe(200);

    const actions = fileActionsAt(server);
    const rename = (from: string, to: string) =>
      actions.move({ kind: 'file', fromPath: `${dirRel}/${from}`, toPath: `${dirRel}/${to}` });
    const before = await actions.locate('file', `${dirRel}/references/old.md`);

    expect((await rename('references/old.md', 'references/taken.md')).status).toBe(409);

    const res = await rename('references/old.md', 'references/deep/new.md');
    expect(res.status).toBe(200);
    expect(before).toMatchObject({ segment: 'documents' });
    expect(res.body.document).toMatchObject({
      id: before?.id,
      path: `${dirRel}/references/deep/new.md`,
    });
    expect(existsSync(resolve(server.contentDir, dirRel, 'references', 'old.md'))).toBe(false);
    expect(
      readFileSync(resolve(server.contentDir, dirRel, 'references', 'deep', 'new.md'), 'utf-8'),
    ).toContain('# Old');
  });

  test('a write reaches root files and custom dirs of the bundle', async () => {
    const dirRel = await putSkill('any-path', 'wide surface', '# Body\n');
    expect((await putSkillFile(dirRel, 'NOTES.md', '# Root note\n')).status).toBe(200);
    expect((await putSkillFile(dirRel, 'assets/tokens/colors.json', '{}\n')).status).toBe(200);
    expect(existsSync(resolve(server.contentDir, dirRel, 'NOTES.md'))).toBe(true);
    expect(existsSync(resolve(server.contentDir, dirRel, 'assets', 'tokens', 'colors.json'))).toBe(
      true,
    );
  });

  test('rejects a write whose path escapes the skill folder', async () => {
    const dir = await putSkill('demo2', 'd', '# D\n');
    const escaping = await putSkillFile(dir, 'references/../../escape.md', 'x');
    expect(escaping.status).toBe(400);
    expect(existsSync(resolve(server.contentDir, '.agents', 'skills', 'escape.md'))).toBe(false);
  });
});
