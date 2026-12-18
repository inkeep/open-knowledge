import { Bash, InMemoryFs } from 'just-bash/browser';
import { describe, expect, test } from 'vitest';
import type { ExecCallOutcome } from '../bash/exec-call.ts';
import type { BrainOperationError } from '../brain-operation-error.ts';
import type { ServedSkill, SkillCatalog } from './catalog.ts';
import { revertStudioSkill, type StudioSkillStore } from './studio-writes.ts';

const FOLDER = '.agents/skills/trip-log';
const TWO = '---\nname: trip-log\ndescription: Use when logging.\n---\n# Version TWO\n';

const encode = (text: string) => new TextEncoder().encode(text);

async function storeOver(
  files: Readonly<Record<string, string>>,
  options: { readonly writeSkillAsset?: StudioSkillStore['writeSkillAsset'] } = {},
): Promise<{ store: StudioSkillStore; fs: InMemoryFs; summaries: string[] }> {
  const fs = new InMemoryFs();
  for (const [path, content] of Object.entries(files)) {
    await fs.mkdir(`/${path.slice(0, path.lastIndexOf('/'))}`, { recursive: true });
    await fs.writeFile(`/${path}`, content);
  }
  const bash = new Bash({ fs, cwd: '/' });
  const skill: ServedSkill = {
    name: 'trip-log',
    path: FOLDER,
    copies: [FOLDER],
    servable: true,
    description: 'Use when logging.',
    frontmatter: { name: 'trip-log', description: 'Use when logging.' },
    files: Object.keys(files).map((path) => ({ path, size: 1, digest: path })),
  };
  const catalog: SkillCatalog = {
    listServedSkills: async () => [skill],
    listServedSkillsWithRevision: async () => ({ skills: [skill], revision: undefined }),
    revision: async () => undefined,
    readServedSkill: async () => undefined,
    readServedSkillFile: async () => undefined,
  };
  const paths = () => {
    const all = new Set<string>();
    for (const path of fs.getAllPaths()) {
      const relative = path.replace(/^\//, '');
      if (relative.startsWith(`${FOLDER}/`) || relative === FOLDER) all.add(relative);
    }
    return [...all];
  };
  const summaries: string[] = [];
  const store: StudioSkillStore = {
    catalog,
    paths,
    documentPaths: paths,
    readStoredHead: async () => ({ ok: false, reason: 'not-found' }),
    run: async (command, summary) => {
      summaries.push(summary);
      return { kind: 'ran', run: await bash.exec(command) } as ExecCallOutcome;
    },
    documents: {
      renameFolder: async () => undefined,
      renameFile: async () => undefined,
      deleteFolder: async () => ({ ok: false }),
      deleteFile: async () => false,
      patchFrontmatter: async () => undefined,
      replaceMarkdown: async () => undefined,
    },
    exclusive: (write) => write(),
    ...(options.writeSkillAsset === undefined ? {} : { writeSkillAsset: options.writeSkillAsset }),
  };
  return { store, fs, summaries };
}

describe('reverting a brain skill to its install version', () => {
  const installed = (name: string) =>
    `---\nname: ${name}\ndescription: Use when logging.\n---\n# Installed\n`;
  const revert = (store: StudioSkillStore, skillMd: string) =>
    revertStudioSkill(store, {
      name: 'trip-log',
      skillMd,
      files: [{ path: 'scripts/run.sh', bytes: encode('echo installed\n') }],
      summary: 'skill-revert: trip-log @ a.1',
    });

  test("writes the skill's current name into an install version recorded under another, keeping its byte order mark", async () => {
    const { store, fs } = await storeOver({ [`${FOLDER}/SKILL.md`]: TWO });

    for (const mark of ['', '\uFEFF']) {
      const reverted = await revert(store, `${mark}${installed('old-log')}`);
      expect(reverted).toEqual({ restoredFiles: ['SKILL.md', 'scripts/run.sh'], warnings: [] });
      const written = await fs.readFileBuffer(`/${FOLDER}/SKILL.md`);
      expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(written)).toBe(
        `${mark}${installed('trip-log')}`,
      );
    }
  });

  test('warns, and writes the install version as recorded, when its SKILL.md has no frontmatter to name', async () => {
    const { store, fs } = await storeOver({ [`${FOLDER}/SKILL.md`]: TWO });

    const reverted = await revert(store, '# Installed without frontmatter\n');

    expect(reverted.warnings).toEqual([
      {
        code: 'skill_frontmatter_not_updated',
        detail:
          "The install version of trip-log's SKILL.md has no frontmatter this server can update, so it was written as recorded and its name may not match the skill.",
      },
    ]);
    expect(await fs.readFile(`/${FOLDER}/SKILL.md`)).toBe('# Installed without frontmatter\n');
  });

  test('a binary file the brain cannot store refuses the revert in revert terms before anything changes', async () => {
    const { store, fs, summaries } = await storeOver({ [`${FOLDER}/SKILL.md`]: TWO });

    const refusal = await revertStudioSkill(store, {
      name: 'trip-log',
      skillMd: installed('trip-log'),
      files: [{ path: 'assets/logo.png', bytes: new Uint8Array([0, 255, 1]) }],
      summary: 'skill-revert: trip-log @ a.1',
    }).catch((error) => error);

    expect((refusal as BrainOperationError).problem).toMatchObject({
      status: 501,
      type: 'urn:openknowledge:error:not-implemented',
      title:
        "trip-log was not reverted, because its install version holds binary files this brain cannot store: assets/logo.png. Nothing was changed. Restore one of its earlier versions instead, or edit the skill's files directly.",
    });
    expect(await fs.readFile(`/${FOLDER}/SKILL.md`)).toBe(TWO);
    expect(summaries).toEqual([]);
  });
});
