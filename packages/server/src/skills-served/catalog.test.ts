import { createHash } from 'node:crypto';
import { estimateSkillCost, SKILL_COMPANION_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core';
import { describe, expect, onTestFinished, test } from 'vitest';
import { memoryStore } from '../bash/crdt-fs.test-helper.ts';
import { consoleRuntimeLoggerFactory, setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { createSkillCatalog } from './catalog.ts';
import {
  listStudioSkillsNamed,
  readStudioSkill,
  readStudioSkillEntries,
  readStudioSkillFile,
} from './studio-reads.ts';

const PDF = '---\nname: pdf\ndescription: Fill PDF forms.\n---\n\n# PDF\n';

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')}`;
}

describe('storage skill catalog', () => {
  test('a host-folder skill lists every bundle file with the size and digest of its served bytes', async () => {
    const script = 'print("é")\n';
    const catalog = createSkillCatalog(
      memoryStore({
        '.claude/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
        '.claude/skills/pdf/scripts/x.py': { content: script, mirrored: false },
        'notes.md': '# Notes\n',
      }),
    );

    expect(await catalog.listServedSkills()).toEqual([
      {
        name: 'pdf',
        path: '.claude/skills/pdf',
        copies: ['.claude/skills/pdf'],
        servable: true,
        description: 'Fill PDF forms.',
        frontmatter: { name: 'pdf', description: 'Fill PDF forms.' },
        files: [
          {
            path: '.claude/skills/pdf/SKILL.md',
            size: Buffer.byteLength(PDF),
            digest: sha256(PDF),
          },
          {
            path: '.claude/skills/pdf/scripts/x.py',
            size: Buffer.byteLength(script),
            digest: sha256(script),
          },
        ],
        size: estimateSkillCost({
          name: 'pdf',
          description: 'Fill PDF forms.',
          skillMd: PDF,
          files: [
            { relPath: 'SKILL.md', content: PDF },
            { relPath: 'scripts/x.py', content: script },
          ],
        }),
      },
    ]);
  });

  test("a skill's size counts its readable references as on-demand cost", async () => {
    const reference = `# Guide\n\n${'detail '.repeat(40)}\n`;
    const catalog = createSkillCatalog(
      memoryStore({
        '.claude/skills/pdf/SKILL.md': PDF,
        '.claude/skills/pdf/references/guide.md': reference,
        '.claude/skills/pdf/scripts/x.py': 'print(1)\n',
      }),
    );

    const [skill] = await catalog.listServedSkills();
    expect(skill?.size?.alwaysOn).toBeGreaterThan(0);
    expect(skill?.size?.onTrigger).toBeGreaterThan(0);
    expect(skill?.size?.onDemand).toBe(Math.round(reference.length / 4));
  });

  test('byte-identical copies collapse to the canonical host folder and a differing copy lists separately', async () => {
    const fork = PDF.replace('# PDF', '# PDF fork');
    const catalog = createSkillCatalog(
      memoryStore({
        '.claude/skills/pdf/SKILL.md': PDF,
        '.claude/skills/pdf/notes.md': 'same\n',
        '.agents/skills/pdf/SKILL.md': PDF,
        '.agents/skills/pdf/notes.md': 'same\n',
        '.cursor/skills/pdf/SKILL.md': PDF,
        '.cursor/skills/pdf/notes.md': 'same\n',
        '.codex/skills/pdf/SKILL.md': fork,
        '.codex/skills/pdf/notes.md': 'same\n',
        '.github/skills/pdf/SKILL.md': PDF,
        '.github/skills/pdf/notes.md': 'different\n',
      }),
    );

    const listed = await catalog.listServedSkills();
    expect(listed.map((skill) => [skill.path, skill.copies])).toEqual(
      expect.arrayContaining([
        ['.agents/skills/pdf', ['.agents/skills/pdf', '.claude/skills/pdf', '.cursor/skills/pdf']],
        ['.codex/skills/pdf', ['.codex/skills/pdf']],
        ['.github/skills/pdf', ['.github/skills/pdf']],
      ]),
    );
    expect(listed).toHaveLength(3);
    expect(listed.find((skill) => skill.path === '.codex/skills/pdf')?.files[0]?.digest).toBe(
      sha256(fork),
    );
  });

  test('only a SKILL.md directly in a host-folder skill folder makes a skill, and its manifest carries nested files', async () => {
    const nested = '---\nname: inner\ndescription: Nested.\n---\n';
    const catalog = createSkillCatalog(
      memoryStore({
        '.claude/skills/pdf/SKILL.md': PDF,
        '.claude/skills/pdf/inner/SKILL.md': nested,
        '.claude/skills/pdf/inner/ref.md': 'ref\n',
        '.claude/skills/pdf/.git/config': '[core]\n',
        '.claude/skills/pdf/.openknowledge/state.md': 'state\n',
        '.claude/skills/no-skill-md/README.md': '# Not a skill\n',
        '.claude/skills/mdx/SKILL.mdx': '---\nname: mdx\ndescription: MDX.\n---\n',
        '.pi/skills/pi-only/SKILL.md': '---\nname: pi-only\ndescription: Pi.\n---\n',
        'skills/loose/SKILL.md': '---\nname: loose\ndescription: Loose.\n---\n',
      }),
    );

    const listed = await catalog.listServedSkills();
    expect(listed.map((skill) => skill.path).sort()).toEqual([
      '.claude/skills/pdf',
      '.pi/skills/pi-only',
    ]);
    expect(listed.find((skill) => skill.name === 'pdf')?.files.map((file) => file.path)).toEqual([
      '.claude/skills/pdf/SKILL.md',
      '.claude/skills/pdf/inner/SKILL.md',
      '.claude/skills/pdf/inner/ref.md',
    ]);
  });

  test('a skill that breaks a serving rule is listed with its reason', async () => {
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': PDF,
      '.claude/skills/logo/SKILL.md': '---\nname: logo\ndescription: Logo.\n---\n',
      '.cursor/skills/renamed/SKILL.md': PDF,
    });
    const catalog = createSkillCatalog({
      ...store,
      registry: {
        ...store.registry,
        folderGraph: () => [
          {
            path: '.claude/skills/logo/assets',
            childFolders: [],
            docs: [],
            assets: [
              {
                path: '.claude/skills/logo/assets/logo.png',
                ext: '.png',
                byteLength: 4,
                updatedAt: 0,
              },
            ],
          },
        ],
      },
    });

    const listed = await catalog.listServedSkills();
    expect(
      listed.map((skill) => [skill.path, skill.servable ? 'servable' : skill.reason]).sort(),
    ).toEqual([
      ['.claude/skills/logo', 'servable'],
      ['.claude/skills/pdf', 'servable'],
      ['.cursor/skills/renamed', 'name_mismatch'],
    ]);
  });

  test('companion metadata participates in limits, bundle copies, and catalog revisions', async () => {
    const store = memoryStore({ '.agents/skills/pdf/SKILL.md': PDF });
    let bytes = 4;
    let digest = 'a'.repeat(64);
    let count = 1;
    const catalog = createSkillCatalog({
      ...store,
      assets: undefined,
      registry: {
        ...store.registry,
        folderGraph: () => [
          {
            path: '.agents/skills/pdf/scripts',
            childFolders: [],
            docs: [],
            assets: Array.from({ length: count }, (_, index) => ({
              path: `.agents/skills/pdf/scripts/run-${index}.py`,
              ext: '.py',
              byteLength: bytes,
              updatedAt: 0,
              sha256: digest,
            })),
          },
        ],
      },
    });
    const first = await catalog.listServedSkillsWithRevision();
    expect(first.skills[0]?.servable).toBe(true);
    expect(first.skills[0]?.files).toContainEqual({
      path: '.agents/skills/pdf/scripts/run-0.py',
      size: 4,
      digest: `sha256:${digest}`,
      kind: 'asset',
    });
    expect((await catalog.readServedSkill('.agents/skills/pdf'))?.assets).toEqual([
      {
        path: '.agents/skills/pdf/scripts/run-0.py',
        size: 4,
        digest: `sha256:${digest}`,
        kind: 'asset',
      },
    ]);
    expect(
      await catalog.readServedSkillFile('.agents/skills/pdf/scripts/run-0.py'),
    ).toBeUndefined();
    expect(
      await readStudioSkillFile(catalog, {
        scope: 'project',
        name: 'pdf',
        path: 'scripts/run-0.py',
      }),
    ).toEqual({
      path: 'scripts/run-0.py',
      kind: 'script',
      text: '',
      asset: {
        size: 4,
        digest: `sha256:${digest}`,
        downloadPath: '/.agents/skills/pdf/scripts/run-0.py',
      },
    });
    expect(
      (await readStudioSkill(catalog, { scope: 'project', name: 'pdf' })).skill.files,
    ).toContainEqual({ path: 'scripts/run-0.py', text: null });
    digest = 'b'.repeat(64);
    expect(await catalog.revision()).not.toBe(first.revision);
    bytes = 16 * 1024 * 1024;
    expect((await catalog.listServedSkills())[0]).toMatchObject({
      servable: false,
      reason: 'too_large',
    });
    bytes = 1;
    count = 512;
    expect((await catalog.listServedSkills())[0]).toMatchObject({
      servable: false,
      reason: 'too_many_files',
    });
  });

  function companionCatalog(companions: Record<string, Uint8Array>, reads: string[] = []) {
    const store = memoryStore({ '.agents/skills/pdf/SKILL.md': PDF });
    const catalog = createSkillCatalog({
      ...store,
      assets: {
        get: async (path: string) => {
          reads.push(path);
          const bytes = companions[path] ?? new Uint8Array();
          return {
            ok: true,
            path,
            byteLength: bytes.byteLength,
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            }),
          };
        },
      },
      registry: {
        ...store.registry,
        folderGraph: () => [
          {
            path: '.agents/skills/pdf/scripts',
            docs: [],
            childFolders: [],
            assets: Object.entries(companions).map(([path, bytes]) => ({
              path,
              ext: path.slice(path.lastIndexOf('.')),
              byteLength: bytes.byteLength,
              updatedAt: 0,
              contentModifiedAt: 0,
              sha256: createHash('sha256').update(bytes).digest('hex'),
            })),
          },
        ],
      },
    });
    return (path: string, folderHost?: boolean) =>
      readStudioSkillFile(
        catalog,
        { scope: 'project', name: 'pdf', path },
        folderHost === undefined ? undefined : { folderHost },
      );
  }

  test('a stored text companion reads as text on every host, and a binary one reads empty', async () => {
    const read = companionCatalog({
      '.agents/skills/pdf/scripts/run.sh': new TextEncoder().encode('echo hi\n'),
      '.agents/skills/pdf/scripts/run.bin': new Uint8Array([0, 255, 128, 10]),
    });

    expect(await read('scripts/run.sh', true)).toMatchObject({
      kind: 'script',
      text: 'echo hi\n',
      asset: { downloadPath: '/.agents/skills/pdf/scripts/run.sh' },
    });
    expect(await read('scripts/run.bin', true)).toMatchObject({ text: '' });
    expect(await read('scripts/run.sh')).toMatchObject({
      kind: 'script',
      text: 'echo hi\n',
      asset: { downloadPath: '/.agents/skills/pdf/scripts/run.sh' },
    });
    expect(await read('scripts/run.bin')).toMatchObject({
      text: '',
      asset: { downloadPath: '/.agents/skills/pdf/scripts/run.bin' },
    });
  });

  test('off a folder host a stored companion over the text bound reads empty with its asset and its bytes are never fetched, and a folder host reads its text', async () => {
    const reads: string[] = [];
    const over = '.agents/skills/pdf/scripts/over-bound.txt';
    const read = companionCatalog(
      {
        '.agents/skills/pdf/scripts/at-bound.txt': new Uint8Array(
          SKILL_COMPANION_TEXT_MAX_BYTES,
        ).fill(0x61),
        [over]: new Uint8Array(SKILL_COMPANION_TEXT_MAX_BYTES + 1).fill(0x61),
      },
      reads,
    );

    expect(await read('scripts/over-bound.txt')).toEqual({
      path: 'scripts/over-bound.txt',
      kind: 'script',
      text: '',
      asset: {
        size: SKILL_COMPANION_TEXT_MAX_BYTES + 1,
        digest: expect.stringMatching(/^sha256:/),
        downloadPath: `/${over}`,
      },
    });
    expect(reads).not.toContain(over);
    expect((await read('scripts/at-bound.txt')).text).toHaveLength(SKILL_COMPANION_TEXT_MAX_BYTES);

    expect(await read('scripts/over-bound.txt', true)).toMatchObject({
      text: 'a'.repeat(SKILL_COMPANION_TEXT_MAX_BYTES + 1),
      asset: { size: SKILL_COMPANION_TEXT_MAX_BYTES + 1, downloadPath: `/${over}` },
    });
    expect(reads).toContain(over);
  });

  test('byte reads preserve inert companion bytes and refuse a changed digest', async () => {
    const bytes = new Uint8Array([0, 255, 128, 10]);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const path = '.agents/skills/pdf/scripts/run.bin';
    const store = memoryStore({ '.agents/skills/pdf/SKILL.md': PDF });
    let changed = false;
    const catalog = createSkillCatalog({
      ...store,
      assets: {
        get: async () => ({
          ok: true,
          path,
          byteLength: 4,
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue(changed ? new Uint8Array(4) : bytes);
              controller.close();
            },
          }),
        }),
      },
      registry: {
        ...store.registry,
        folderGraph: () => [
          {
            path: '.agents/skills/pdf/scripts',
            docs: [],
            childFolders: [],
            assets: [
              {
                path,
                ext: '.bin',
                byteLength: 4,
                updatedAt: 0,
                contentModifiedAt: 0,
                sha256: digest,
              },
            ],
          },
        ],
      },
    });
    expect(
      await readStudioSkillFile(catalog, {
        scope: 'project',
        name: 'pdf',
        path: 'scripts/run.bin',
        bytes: '1',
      }),
    ).toEqual({
      path: 'scripts/run.bin',
      kind: 'script',
      text: '',
      base64: 'AP+ACg==',
      sha256: digest,
    });
    changed = true;
    await expect(
      readStudioSkillFile(catalog, {
        scope: 'project',
        name: 'pdf',
        path: 'scripts/run.bin',
        bytes: '1',
      }),
    ).rejects.toMatchObject({ problem: { status: 409 } });
  });

  test('an open-knowledge copy without a version stamp is served only by a host that serves unstamped built-ins', async () => {
    const files = {
      '.agents/skills/openknowledge/SKILL.md':
        '---\nname: openknowledge\ndescription: Guidance.\n---\n# Guidance\n',
    };
    const servability = async (servesUnstampedBuiltinSkill: boolean) => {
      const listed = await createSkillCatalog({
        ...memoryStore(files),
        ...(servesUnstampedBuiltinSkill ? { servesUnstampedBuiltinSkill } : {}),
      }).listServedSkills();
      return listed.map((skill) => (skill.servable ? 'servable' : skill.reason));
    };

    expect(await servability(false)).toEqual(['reserved_name']);
    expect(await servability(true)).toEqual(['servable']);
  });

  test('the brain skills listing reports the version each open-knowledge copy records', async () => {
    const skillMd = (description: string, metadata: string) =>
      `---\nname: openknowledge\ndescription: ${description}\nmetadata:\n${metadata}---\n# ${description}\n`;
    const catalog = createSkillCatalog(
      memoryStore({
        '.agents/skills/openknowledge/SKILL.md': skillMd(
          'Cloud.',
          '  openknowledge-channel: cloud\n  openknowledge-version: 0.9.0\n',
        ),
        '.claude/skills/openknowledge/SKILL.md': skillMd(
          'Synced.',
          '  openknowledge-channel: cloud\n',
        ),
        '.cursor/skills/openknowledge/SKILL.md': skillMd(
          'Stable.',
          '  openknowledge-version: 0.8.0\n',
        ),
      }),
    );

    const { skills } = await listStudioSkillsNamed(
      catalog,
      await catalog.listServedSkillsWithRevision(),
      new Set(['openknowledge']),
    );

    expect(
      skills
        .map((skill) => ({
          hosts: skill.hosts,
          managedVersion: skill.managedVersion,
        }))
        .sort((a, b) => (a.hosts[0] ?? '').localeCompare(b.hosts[0] ?? '')),
    ).toEqual([
      { hosts: ['agents'], managedVersion: '0.9.0' },
      { hosts: ['claude'], managedVersion: undefined },
      { hosts: ['cursor'], managedVersion: '0.8.0' },
    ]);
  });

  test('a full list reads past the per-command exec read budget', async () => {
    const files: Record<string, string> = {};
    for (let skill = 0; skill < 11; skill++) {
      const name = `bulk-${skill}`;
      files[`.claude/skills/${name}/SKILL.md`] = `---\nname: ${name}\ndescription: Bulk.\n---\n`;
      for (let file = 0; file < 460; file++)
        files[`.claude/skills/${name}/refs/${file}.md`] = `${file}\n`;
    }
    const listed = await createSkillCatalog(memoryStore(files)).listServedSkills();
    expect(listed.filter((skill) => skill.servable)).toHaveLength(11);
    expect(listed.reduce((count, skill) => count + skill.files.length, 0)).toBe(11 * 461);
  });

  test('listing many large skills returns their manifests within a bounded heap', async () => {
    const files: Record<string, { content: string; mirrored: false }> = {};
    for (let index = 0; index < 80; index++) {
      const name = `bulk-${index}`;
      files[`.claude/skills/${name}/SKILL.md`] = {
        content: `---\nname: ${name}\ndescription: Bulk.\n---\n`,
        mirrored: false,
      };
    }
    const store = memoryStore(files);
    const catalog = createSkillCatalog({
      ...store,
      ledger: {
        ...store.ledger,
        readStoredHead: async (name) => {
          const head = await store.ledger.readStoredHead(name);
          const index = Number(/bulk-(\d+)/.exec(name)?.[1] ?? 0);
          return head.ok
            ? {
                ...head,
                content: `${head.content}${Buffer.alloc(2 * 1024 * 1024, 33 + index).toString('utf8')}`,
              }
            : head;
        },
      },
    });

    const listed = await catalog.listServedSkills();
    expect(listed).toHaveLength(80);
    expect(listed.every((skill) => skill.files[0]?.size > 2 * 1024 * 1024)).toBe(true);
  });

  test('an unchanged catalog lists again without reading any document', async () => {
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
      '.claude/skills/pdf/scripts/x.py': { content: 'print(1)\n', mirrored: false },
      '.claude/skills/pdf/references/guide.md': '# Guide\n',
      '.cursor/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
      'notes.md': '# Notes\n',
    });
    const catalog = createSkillCatalog(store);
    const first = await catalog.listServedSkills();
    const reads = { ...store.counts };

    expect(await catalog.listServedSkills()).toEqual(first);
    expect(await catalog.listServedSkills({ name: 'pdf' })).toEqual(first);
    expect(store.counts).toEqual(reads);
  });

  test('an edited SKILL.md lists with its new bytes on the next call', async () => {
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
      '.claude/skills/pdf/references/guide.md': '# Guide\n',
    });
    const catalog = createSkillCatalog(store);
    await catalog.listServedSkills();

    store.editAfterMirror('.claude/skills/pdf/SKILL.md', (text) =>
      text.insert(text.length, '\nUpdated steps.\n'),
    );
    const edited = store.headText('.claude/skills/pdf/SKILL.md');
    const [skill] = await catalog.listServedSkills();

    expect(skill?.files[0]).toEqual({
      path: '.claude/skills/pdf/SKILL.md',
      size: Buffer.byteLength(edited),
      digest: sha256(edited),
    });
  });

  test('a file whose mirror lags its head lists with its stored head and lists again without a read', async () => {
    const guide = '.claude/skills/pdf/references/guide.md';
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
      [guide]: '# Guide\n',
    });
    const catalog = createSkillCatalog(store);
    await catalog.listServedSkills();
    store.editAfterMirror(guide, (text) => text.insert(text.length, 'More.\n'));

    const [skill] = await catalog.listServedSkills();
    expect(skill?.files.find((file) => file.path === guide)?.digest).toBe(
      sha256(store.headText(guide)),
    );
    const listed = { ...store.counts };
    await catalog.listServedSkills();
    expect(store.counts).toEqual(listed);
  });

  test('each skill read right after a commit returns the stored head while the mirror lags it', async () => {
    const guide = '.claude/skills/pdf/references/guide.md';
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': PDF,
      [guide]: '# Guide\n',
    });
    store.editAfterMirror(guide, (text) => text.insert(text.length, 'More.\n'));
    const edited = store.headText(guide);

    expect((await createSkillCatalog(store).readServedSkill('.claude/skills/pdf'))?.files).toEqual([
      { path: '.claude/skills/pdf/SKILL.md', text: PDF },
      { path: guide, text: edited },
    ]);
    expect((await createSkillCatalog(store).readServedSkillFile(guide))?.text).toBe(edited);
    const bytes = await createSkillCatalog(store).readServedSkillBytes(guide);
    expect(bytes && new TextDecoder().decode(bytes)).toBe(edited);
  });

  test('a skill read whose stored heads cannot be stated reads the stored head and logs the failed stat', async () => {
    const guide = '.claude/skills/pdf/references/guide.md';
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': PDF,
      [guide]: '# Guide\n',
    });
    store.editAfterMirror(guide, (text) => text.insert(text.length, 'More.\n'));
    const edited = store.headText(guide);
    const warned: unknown[] = [];
    const previous = setRuntimeLoggerFactory((name) => ({
      ...consoleRuntimeLoggerFactory(name),
      warn: (data) => {
        warned.push(data);
      },
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });
    const unstated = () =>
      createSkillCatalog({
        ...store,
        corpus: {
          ...store.corpus,
          statStoredHeads: async () => {
            throw new Error('stat refused');
          },
        },
      });

    expect((await unstated().readServedSkill('.claude/skills/pdf'))?.files).toEqual([
      { path: '.claude/skills/pdf/SKILL.md', text: PDF },
      { path: guide, text: edited },
    ]);
    expect((await unstated().readServedSkillFile(guide))?.text).toBe(edited);
    const bytes = await unstated().readServedSkillBytes(guide);
    expect(bytes && new TextDecoder().decode(bytes)).toBe(edited);
    expect(warned).toContainEqual(expect.objectContaining({ outcome: 'stored-head-stat-failed' }));
  });

  test('the catalog revision survives a restart over unchanged skills and moves when a skill changes', async () => {
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
      '.claude/skills/pdf/references/guide.md': '# Guide\n',
      'notes.md': '# Notes\n',
    });
    const listing = await createSkillCatalog(store).listServedSkillsWithRevision();
    const restarted = createSkillCatalog(store);

    expect(listing.revision).toEqual(expect.any(String));
    expect(await restarted.revision()).toBe(listing.revision);

    store.editAfterMirror('.claude/skills/pdf/SKILL.md', (text) =>
      text.insert(text.length, '\nUpdated steps.\n'),
    );
    const edited = await restarted.revision();
    expect(edited).not.toBe(listing.revision);
    expect((await restarted.listServedSkillsWithRevision()).revision).toBe(edited);
  });

  test('adding a skill folder moves the catalog revision', async () => {
    const one = memoryStore({ '.claude/skills/pdf/SKILL.md': PDF });
    const two = memoryStore({
      '.claude/skills/pdf/SKILL.md': PDF,
      '.claude/skills/csv/SKILL.md': PDF.replace('pdf', 'csv'),
    });

    expect(await createSkillCatalog(one).revision()).not.toBe(
      await createSkillCatalog(two).revision(),
    );
  });

  test('a listing that read a file past the stored head it stated carries no revision', async () => {
    const guide = '.claude/skills/pdf/references/guide.md';
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
      [guide]: '# Guide\n',
    });
    store.editAfterMirror(guide, (text) => text.insert(text.length, 'More.\n'));
    let commitsDuringStat = 1;
    const catalog = createSkillCatalog({
      ...store,
      corpus: {
        ...store.corpus,
        statStoredHeads: async (names) => {
          const stats = await store.corpus.statStoredHeads(names);
          if (commitsDuringStat-- > 0)
            store.editAfterMirror(guide, (text) => text.insert(text.length, 'Again.\n'));
          return stats;
        },
      },
    });

    expect((await catalog.listServedSkillsWithRevision()).revision).toBeUndefined();
    store.catchUpMirror(guide);
    expect((await catalog.listServedSkillsWithRevision()).revision).toBe(await catalog.revision());
  });

  test('a content listing reads every skill from one snapshot and carries the revision a plain listing does', async () => {
    const csv = PDF.replace('pdf', 'csv');
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
      '.claude/skills/pdf/references/guide.md': '# Guide\n',
      '.claude/skills/csv/SKILL.md': { content: csv, mirrored: false },
    });
    const catalog = createSkillCatalog(store);
    const listing = await catalog.listServedSkillsWithContent?.({ maxBytes: 1024 * 1024 });

    if (listing?.kind !== 'listed') throw new Error('expected the skills to be listed');
    expect(store.calls.catalogSnapshot).toBe(1);
    expect(store.calls.statStoredHeads).toBe(1);
    expect(listing.bundles.get('.claude/skills/pdf')?.files).toEqual([
      { path: '.claude/skills/pdf/SKILL.md', text: PDF },
      { path: '.claude/skills/pdf/references/guide.md', text: '# Guide\n' },
    ]);
    expect(listing.bundles.get('.claude/skills/csv')?.files).toEqual([
      { path: '.claude/skills/csv/SKILL.md', text: csv },
    ]);
    expect(listing.revision).toBe(await catalog.revision());
  });

  test('a content listing whose text passes the byte bound answers too-large', async () => {
    const catalog = createSkillCatalog(
      memoryStore({ '.claude/skills/pdf/SKILL.md': PDF, '.claude/skills/csv/SKILL.md': PDF }),
    );
    expect(
      await catalog.listServedSkillsWithContent?.({ maxBytes: Buffer.byteLength(PDF) }),
    ).toEqual({ kind: 'too-large' });
  });

  test('an identical copy stops loading when its request is cancelled during the read', async () => {
    const folder = '.claude/skills/pdf';
    const store = memoryStore({
      '.agents/skills/pdf/SKILL.md': PDF,
      [`${folder}/SKILL.md`]: PDF,
    });
    const controller = new AbortController();
    const catalog = createSkillCatalog({
      ...store,
      corpus: {
        ...store.corpus,
        statStoredHeads: async (names) => {
          if (names.length === 1 && names[0] === `${folder}/SKILL.md`)
            controller.abort(new Error('read deadline'));
          return store.corpus.statStoredHeads(names);
        },
      },
    });
    await expect(
      readStudioSkillEntries(
        catalog,
        { name: 'pdf', scope: 'project', folder },
        { content: true, signal: controller.signal },
      ),
    ).rejects.toThrow('read deadline');
  });

  test('a content listing stops before reading another skill once its request is aborted', async () => {
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
      '.claude/skills/csv/SKILL.md': { content: PDF.replace('pdf', 'csv'), mirrored: false },
    });
    const controller = new AbortController();
    controller.abort(new Error('read deadline'));
    const catalog = createSkillCatalog(store);
    await catalog.listServedSkills();
    const statStoredHeads = store.calls.statStoredHeads;
    const catalogSnapshot = store.calls.catalogSnapshot;

    await expect(
      catalog.listServedSkillsWithContent?.({ signal: controller.signal, maxBytes: 1024 * 1024 }),
    ).rejects.toThrow('read deadline');
    expect(store.calls.statStoredHeads).toBe(statStoredHeads);
    expect(store.calls.catalogSnapshot).toBe(catalogSnapshot);
  });

  test('a content listing keeps the row of a skill whose file disappears mid-read without its content or a revision', async () => {
    const guide = '.claude/skills/pdf/references/guide.md';
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
      [guide]: { content: '# Guide\n', mirrored: false },
      '.claude/skills/csv/SKILL.md': PDF.replace('pdf', 'csv'),
    });
    let guideReads = 0;
    const catalog = createSkillCatalog({
      ...store,
      corpus: {
        ...store.corpus,
        statStoredHeads: async (names) => {
          const stats = await store.corpus.statStoredHeads(names);
          store.editAfterMirror(guide, (text) => text.insert(text.length, 'Again.\n'));
          return stats;
        },
      },
      ledger: {
        ...store.ledger,
        readStoredHead: async (name) =>
          name === guide && guideReads++ > 0
            ? { ok: false, reason: 'not-found' }
            : store.ledger.readStoredHead(name),
      },
    });
    const listing = await catalog.listServedSkillsWithContent?.({ maxBytes: 1024 * 1024 });

    if (listing?.kind !== 'listed') throw new Error('expected the skills to be listed');
    expect(guideReads).toBe(2);
    expect(listing.skills.map((skill) => skill.path).sort()).toEqual([
      '.claude/skills/csv',
      '.claude/skills/pdf',
    ]);
    expect(listing.bundles.has('.claude/skills/pdf')).toBe(false);
    expect(listing.missing.has('.claude/skills/pdf')).toBe(true);
    expect(listing.bundles.has('.claude/skills/csv')).toBe(true);
    expect(listing.revision).toBeUndefined();
  });

  test('a repeated skill or skill file read reads no document, and an edit reads its new bytes at once', async () => {
    const skillMd = '.claude/skills/pdf/SKILL.md';
    const script = '.claude/skills/pdf/scripts/x.py';
    const store = memoryStore({
      [skillMd]: { content: PDF, mirrored: false },
      [script]: { content: 'print(1)\n', mirrored: false },
      '.claude/skills/pdf/references/guide.md': '# Guide\n',
    });
    const catalog = createSkillCatalog(store);
    const bundle = await catalog.readServedSkill('.claude/skills/pdf');
    const file = await catalog.readServedSkillFile(script);
    expect(file?.text).toBe('print(1)\n');
    const reads = { ...store.counts };

    expect(await catalog.readServedSkill('.claude/skills/pdf')).toEqual(bundle);
    expect(await catalog.readServedSkillFile(script)).toEqual(file);
    expect(await catalog.readServedSkillFile(skillMd)).toMatchObject({ text: PDF });
    expect(store.counts).toEqual(reads);

    store.editAfterMirror(skillMd, (text) => text.insert(text.length, '\nUpdated steps.\n'));
    const edited = store.headText(skillMd);
    const after = await catalog.readServedSkill('.claude/skills/pdf');
    expect(after?.files.find((entry) => entry.path === skillMd)?.text).toBe(edited);
    expect(after?.skill.files.find((entry) => entry.path === skillMd)?.digest).toBe(sha256(edited));
    expect((await catalog.readServedSkillFile(skillMd))?.text).toBe(edited);
    expect((await catalog.readServedSkillFile(script))?.text).toBe('print(1)\n');
    expect(store.counts.headReads - reads.headReads).toBe(1);
  });

  test('a skill file read right after a listing reads no document', async () => {
    const store = memoryStore({
      '.claude/skills/pdf/SKILL.md': { content: PDF, mirrored: false },
      '.claude/skills/pdf/scripts/x.py': { content: 'print(1)\n', mirrored: false },
    });
    const catalog = createSkillCatalog(store);
    await catalog.listServedSkills();
    const reads = { ...store.counts };

    expect((await catalog.readServedSkillFile('.claude/skills/pdf/SKILL.md'))?.text).toBe(PDF);
    expect((await catalog.readServedSkill('.claude/skills/pdf'))?.files).toEqual([
      { path: '.claude/skills/pdf/SKILL.md', text: PDF },
      { path: '.claude/skills/pdf/scripts/x.py', text: 'print(1)\n' },
    ]);
    expect(store.counts).toEqual(reads);
  });

  test('a file inside a skill folder reads with the skill it belongs to, and anything else reads as absent', async () => {
    const catalog = createSkillCatalog(
      memoryStore({
        '.claude/skills/pdf/SKILL.md': PDF,
        '.claude/skills/pdf/scripts/x.py': 'print(1)\n',
        '.claude/skills/pdf-extra/SKILL.md': PDF,
        'notes.md': '# Notes\n',
      }),
    );

    const read = await catalog.readServedSkillFile('.claude/skills/pdf/scripts/x.py');
    expect(read?.text).toBe('print(1)\n');
    expect(read?.skill).toMatchObject({ name: 'pdf', path: '.claude/skills/pdf', servable: true });
    expect(await catalog.readServedSkillFile('.claude/skills/pdf/missing.md')).toBeUndefined();
    expect(await catalog.readServedSkillFile('.claude/skills/pdf')).toBeUndefined();
    expect(await catalog.readServedSkillFile('notes.md')).toBeUndefined();
  });

  test('on a folder host a reference asked for as .md opens its .mdx file, and Cloud does not', async () => {
    const catalog = createSkillCatalog(
      memoryStore({
        '.claude/skills/pdf/SKILL.md': PDF,
        '.claude/skills/pdf/references/guide.mdx': '# Guide\n',
      }),
    );

    const query = { name: 'pdf', scope: 'project', path: 'references/guide.md' } as const;
    expect(await readStudioSkillFile(catalog, query, { folderHost: true })).toEqual({
      path: 'references/guide.mdx',
      kind: 'reference',
      text: '# Guide\n',
    });
    await expect(readStudioSkillFile(catalog, query)).rejects.toMatchObject({
      problem: { status: 404 },
    });
    await expect(
      readStudioSkillFile(
        catalog,
        { name: 'pdf', scope: 'project', path: 'references/gone.md' },
        { folderHost: true },
      ),
    ).rejects.toMatchObject({ problem: { status: 404 } });
  });

  test('a folder host list carries size, its editors and hub state, and Cloud carries none', async () => {
    const catalog = createSkillCatalog(memoryStore({ '.claude/skills/pdf/SKILL.md': PDF }));

    const listing = await catalog.listServedSkillsWithRevision();
    const names = new Set(['pdf']);
    const [publicEntry] = (await listStudioSkillsNamed(catalog, listing, names)).skills;
    expect(publicEntry).not.toHaveProperty('size');
    expect(publicEntry).not.toHaveProperty('installableEditors');
    expect(publicEntry?.hubOffered).toBe(true);

    const [localEntry] = (
      await listStudioSkillsNamed(catalog, listing, names, {
        local: { installableEditors: () => ['claude', 'codex'], hubOffered: () => false },
      })
    ).skills;
    expect(localEntry?.size?.onTrigger).toBeGreaterThan(0);
    expect(localEntry?.installableEditors).toEqual(['claude', 'codex']);
    expect(localEntry?.hubOffered).toBe(false);
  });
});
