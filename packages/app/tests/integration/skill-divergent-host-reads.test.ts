import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  cliFetch,
  createTestServer,
  fetchDocumentContent,
  recheckLocalFiles,
  type TestServer,
} from './test-harness';

let server: TestServer;
const base = () => `http://127.0.0.1:${server.port}`;

function writeBundle(root: string, name: string, marker: string, refName: string): void {
  const dir = join(server.contentDir, root, name);
  mkdirSync(join(dir, 'references'), { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${marker} copy.\n---\n\n# ${marker}\n`,
  );
  writeFileSync(join(dir, 'references', refName), `# ${marker} reference\n`);
}

beforeAll(async () => {
  server = await createTestServer();
  writeBundle('.agents/skills', 'open-knowledge', 'agents-side', 'from-agents.md');
  writeBundle('.claude/skills', 'open-knowledge', 'claude-side', 'from-claude.md');
  writeBundle('.agents/skills', 'reviewer', 'agents-side', 'from-agents.md');
  writeBundle('.claude/skills', 'reviewer', 'claude-side', 'from-claude.md');
  await recheckLocalFiles(server);
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

interface ServedSkill {
  path: string;
  forks: Array<{ host: string; path: string; description: string | null }>;
  filePaths: string[];
  files: Array<{ path: string; text: string | null }>;
}

async function skillOf(name: string): Promise<ServedSkill> {
  const res = await cliFetch(`${base()}/v1/brains/local/skills/${name}?includeContent=true`);
  expect(res.status).toBe(200);
  return (await res.json()) as ServedSkill;
}

async function docAt(documentPath: string) {
  const res = await fetchDocumentContent(base(), `${documentPath}.md`);
  return { status: res.status, content: ((await res.json()) as { content?: string }).content };
}

describe('divergent same-name skills read per copy', () => {
  for (const name of ['open-knowledge', 'reviewer']) {
    test(`${name}: the skill serves its .agents bundle and lists the other host's copy as a fork`, async () => {
      const skill = await skillOf(name);

      expect(skill.path).toBe(`.agents/skills/${name}/SKILL.md`);
      expect(skill.files[0]?.text).toContain('agents-side');
      expect(skill.forks).toEqual([
        expect.objectContaining({ host: 'claude', path: `.claude/skills/${name}/SKILL.md` }),
      ]);
      expect((await docAt(`.claude/skills/${name}/SKILL`)).content).toContain('claude-side');
    });

    test(`${name}: bundle FILES come from the served copy, not its namesake`, async () => {
      const skill = await skillOf(name);

      expect(skill.filePaths).toEqual(['references/from-agents.md']);
      expect(skill.files.map((f) => f.path)).toContain('references/from-agents.md');
      expect(skill.files.map((f) => f.path)).not.toContain('references/from-claude.md');
    });

    test(`${name}: a reference file reads from the addressed copy`, async () => {
      const own = await docAt(`.agents/skills/${name}/references/from-agents`);
      expect(own.status).toBe(200);
      expect(own.content).toContain('agents-side');

      expect((await docAt(`.agents/skills/${name}/references/from-claude`)).status).toBe(404);
      expect((await docAt(`.claude/skills/${name}/references/from-claude`)).content).toContain(
        'claude-side',
      );
    });
  }
});
