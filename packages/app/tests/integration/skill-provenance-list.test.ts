import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { writeDocumentAt } from '../write-document.test-helper.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  brainApiUrl,
  cliFetch,
  createTestServer,
  pollUntil,
  type TestServer,
} from './test-harness';

const BOM = '\uFEFF';

function write(root: string, rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

describe('project skill provenance in the skills list', () => {
  let contentDir: string;
  let home: string;
  let server: TestServer;

  const listed = async (name: string) => {
    const list = (await (await cliFetch(brainApiUrl(server.port, 'skills'))).json()) as {
      items: Array<{
        name: string;
        path: string;
        origin: { source: string } | null;
        modified: boolean;
      }>;
    };
    return list.items.find((skill) => skill.name === name);
  };

  beforeEach(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-skill-provenance-list-'));
    home = mkdtempSync(join(tmpdir(), 'ok-skill-provenance-list-home-'));
    write(
      contentDir,
      '.claude/skills/marked/SKILL.md',
      `${BOM}---\nname: marked\ndescription: Use when marking.\n---\n\n# Marked\n`,
    );
    write(contentDir, '.claude/skills/marked/references/guide.md', '# Guide\n');
    write(
      brainStateRoot(contentDir),
      '.openknowledge/skills-lock.json',
      JSON.stringify({
        schema: 1,
        skills: {
          marked: {
            source: 'https://github.com/acme/skills',
            contentHash: 'upstream-hash',
            files: ['references/guide.md'],
            localHash: parseSkillDir(join(contentDir, '.claude/skills/marked'))?.contentHash,
            importedAt: '2026-10-01T00:00:00.000Z',
          },
        },
      }),
    );
    server = await createTestServer({ contentDir, configHomedirOverride: home });
  }, HARNESS_BOOT_TIMEOUT_MS);

  afterEach(async () => {
    await server.cleanup();
    rmSync(contentDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  test('an imported skill whose SKILL.md starts with a byte order mark lists unmodified until it is edited', async () => {
    const unedited = await listed('marked');
    expect(unedited?.origin?.source).toBe('https://github.com/acme/skills');
    expect(unedited?.modified).toBe(false);

    const skillDir = (unedited?.path ?? '').replace(/\/SKILL\.md$/, '');
    const edit = await writeDocumentAt(
      `http://127.0.0.1:${server.port}/v1/brains/local`,
      `${skillDir}/references/guide.md`,
      { content: '# Guide, edited\n', mode: 'replace' },
    );
    expect(edit.status).toBe(200);

    await pollUntil(
      async () => (await listed('marked'))?.modified === true,
      10_000,
      100,
      'the edited skill lists as modified',
    );
  });
});
