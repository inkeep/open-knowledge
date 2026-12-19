import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import {
  type EditorId,
  encodeSkillCompanion,
  parseFrontmatterRecord,
  SkillFetchError,
  SkillNotFoundError,
  SkillRegistryUnreachableError,
  SkillSubpathNotFoundError,
  skillFileDigest,
  stripFrontmatter,
  WebsiteSkillPolicyError,
} from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Bash, InMemoryFs } from 'just-bash/browser';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { outsideTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import type { ExecCallOutcome } from '../bash/exec-call.ts';
import {
  BrainOperationError,
  CommittedChangeError,
  operationProblem,
} from '../brain-operation-error.ts';
import { getLogger } from '../logger.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { reservedBuiltinSkillTitle } from '../skill-bundles.ts';
import { createSkillProvenance, skillsLockPath } from '../skill-provenance.ts';
import { publicSkillFetchTransports } from '../skills-marketplace/fetch-transports.test-helper.ts';
import { createLocalSkillSources } from '../skills-marketplace/local-sources.ts';
import { StaleStagedWriteError, type StoredHeadVersion } from '../storage/providers.ts';
import type { ServedSkill, ServedSkillBundle, SkillCatalog } from './catalog.ts';
import type {
  LocalSkillImports,
  SourceSkill,
  SourceSkillResult,
  SourceSkillWanted,
} from './local-skill-sources.ts';
import {
  type BrainSkillImportRequest,
  BrainSkillImportRequestSchema,
  SkillInlineImportRequestSchema,
} from './studio-api-contract.ts';
import { studioSkillProvenanceHost } from './studio-provenance.ts';
import type { LocalSkillHost } from './studio-store.ts';
import {
  deleteSkillCopy,
  deleteStudioSkill,
  deleteStudioSkillFile,
  duplicateStudioSkill,
  importStudioSkill,
  importStudioSkillsBulk,
  installStudioSkill,
  patchStudioSkill,
  putStudioSkill,
  putStudioSkillFile,
  recordMoveBaseline,
  reimportStudioSkill,
  reimportStudioSkillsBulk,
  reimportsFromSource,
  renameStudioSkill,
  renameStudioSkillFile,
  resolveStudioSkillFork,
  type SkillBaselineRequest,
  type SkillFolderDeleteOptions,
  type StudioSkillDocuments,
  type StudioSkillLinks,
  type StudioSkillStore,
} from './studio-writes.ts';

const direct: StudioSkillStore['exclusive'] = (write) => write();

const unexpected = (what: string) => () => Promise.reject(new Error(`unexpected ${what}`));

const noDocuments: StudioSkillDocuments = {
  renameFolder: unexpected('folder rename'),
  renameFile: unexpected('file rename'),
  deleteFolder: unexpected('folder delete'),
  deleteFile: unexpected('file delete'),
  patchFrontmatter: unexpected('frontmatter patch'),
  replaceMarkdown: unexpected('markdown write'),
};

function recordingDocuments(
  steps: string[],
  fail?: { readonly step: string; readonly error: unknown },
  inTurn: () => boolean = () => true,
  unreadable: ReadonlySet<string> = new Set(),
): StudioSkillDocuments {
  const step = async (name: string) => {
    steps.push(inTurn() ? name : `outside a queue turn: ${name}`);
    if (fail?.step === name) throw fail.error;
  };
  return {
    renameFolder: (from, to, summary) => step(`rename ${from} -> ${to} (${summary})`),
    renameFile: async (from, to, summary) => {
      await step(`rename file ${from} -> ${to} (${summary})`);
      return undefined;
    },
    deleteFolder: async (folder, summary, options) => {
      if (options?.expectedId !== undefined && options.expectedId !== `id:${folder}`)
        return { ok: false };
      await step(`delete ${folder}${options?.permanent ? ' for good' : ''} (${summary})`);
      return { ok: true, trashEntryId: `trash:${folder}` };
    },
    deleteFile: async (path, summary) => {
      await step(`delete file ${path} (${summary})`);
      return true;
    },
    patchFrontmatter: async (path, patch) => {
      await step(`patch ${path} ${JSON.stringify(patch)}`);
      return unreadable.has(path)
        ? operationProblem(400, 'invalid-frontmatter-patch', 'Unreadable frontmatter.').problem
        : undefined;
    },
    replaceMarkdown: (path, markdown) => step(`markdown ${path} ${JSON.stringify(markdown)}`),
  };
}

function duplicateRig(skillMd: string) {
  const fs = new InMemoryFs();
  const bash = new Bash({ fs, cwd: '/' });
  const source: ServedSkill = {
    name: 'pdf',
    path: '.agents/skills/pdf',
    copies: ['.agents/skills/pdf'],
    servable: true,
    description: 'PDF.',
    frontmatter: { name: 'pdf', description: 'PDF.' },
    files: [],
  };
  const bundle: ServedSkillBundle = {
    skill: source,
    files: [
      { path: storedDocumentPath('.agents/skills/pdf/SKILL.md'), text: skillMd },
      {
        path: storedDocumentPath('.agents/skills/pdf/references/guide.md'),
        text: '# Guide\r\n\r\nKeep  this.\n',
      },
    ],
  };
  const ran: string[] = [];
  const store: StudioSkillStore = {
    catalog: {
      listServedSkills: async (filter) =>
        filter?.name === undefined || filter.name === 'pdf' ? [source] : [],
      readServedSkill: async (path) => (path === source.path ? bundle : undefined),
      readServedSkillFile: async () => undefined,
    },
    paths: () => bundle.files.map((file) => file.path),
    run: async (command) => {
      ran.push(command);
      return { kind: 'ran', run: await bash.exec(command) } as ExecCallOutcome;
    },
    documents: noDocuments,
    exclusive: direct,
  };
  return { fs, store, ran };
}

test('a duplicate renames the copy and keeps its frontmatter comments, keys and other files', async () => {
  const skillMd = [
    '---',
    '# keep this comment',
    'name: pdf',
    'description: PDF.',
    'tags: [audit, reusable]',
    '---',
    '# PDF',
    '',
  ].join('\n');
  const { fs, store } = duplicateRig(skillMd);

  await expect(
    duplicateStudioSkill(store, { scope: 'project', name: 'pdf', toName: 'pdf-copy' }),
  ).resolves.toEqual({ name: 'pdf-copy' });

  expect(await fs.readFile('/.agents/skills/pdf-copy/SKILL.md')).toMatch(
    /^---\n# keep this comment\nname: pdf-copy\ndescription: PDF\.\ntags: \[\s*audit,\s*reusable\s*\]\n---\n# PDF\n$/,
  );
  expect(await fs.readFile('/.agents/skills/pdf-copy/references/guide.md')).toBe(
    '# Guide\r\n\r\nKeep  this.\n',
  );
});

test('a duplicate whose source frontmatter cannot be parsed names the reason and writes nothing', async () => {
  const { store, ran } = duplicateRig('---\nname: [unclosed\n---\n\nBody.\n');

  const refusal = await duplicateStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    toName: 'pdf-copy',
  }).catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(BrainOperationError);
  const problem = (refusal as BrainOperationError).problem;
  expect(problem).toMatchObject({
    status: 400,
    type: 'urn:openknowledge:error:invalid-request',
  });
  expect(problem.title).toBe('The frontmatter of pdf could not be read, so no copy was written.');
  expect(problem.options?.detail).toMatch(
    /^Duplicate failed \(parse_failed \(frontmatter region unparseable: .+\)\)\. The source "project:pdf" was not touched\.$/,
  );
  expect(ran).toEqual([]);
});

test('a duplicate whose renamed frontmatter would be too large names the cause and writes nothing', async () => {
  const { store, ran } = duplicateRig(
    `---\nname: pdf\ndescription: ${'x'.repeat(70_000)}\n---\n# PDF\n`,
  );

  const refusal = await duplicateStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    toName: 'pdf-copy',
  }).catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(BrainOperationError);
  const problem = (refusal as BrainOperationError).problem;
  expect(problem.status).toBe(400);
  expect(problem.title).toBe(
    'The frontmatter of pdf could not take the new name, so no copy was written.',
  );
  expect(problem.options?.detail).toMatch(
    /^Duplicate failed \(region_too_large \(frontmatter region too large: \d+ > 65536 bytes\)\)\. The source "project:pdf" was not touched\.$/,
  );
  expect(ran).toEqual([]);
});

test('install refuses a failed bundle write without reporting the copy as installed', async () => {
  const fs = new InMemoryFs();
  await fs.mkdir('/.cursor/skills/pdf', { recursive: true });
  await fs.writeFile('/.cursor/skills/pdf/references', 'occupied\n');
  const bash = new Bash({ fs, cwd: '/' });
  const source: ServedSkill = {
    name: 'pdf',
    path: '.agents/skills/pdf',
    copies: ['.agents/skills/pdf'],
    servable: true,
    description: 'PDF.',
    frontmatter: { name: 'pdf', description: 'PDF.' },
    files: [],
  };
  const bundle: ServedSkillBundle = {
    skill: source,
    files: [
      {
        path: storedDocumentPath('.agents/skills/pdf/SKILL.md'),
        text: '---\nname: pdf\ndescription: PDF.\n---\n',
      },
      { path: storedDocumentPath('.agents/skills/pdf/references/a.md'), text: 'reference\n' },
      { path: storedDocumentPath('.agents/skills/pdf/notes.md'), text: 'notes\n' },
    ],
  };
  const catalog: SkillCatalog = {
    listServedSkills: async () => [source],
    listServedSkillsWithRevision: async () => ({ skills: [source], revision: undefined }),
    revision: async () => undefined,
    readServedSkill: async () => bundle,
    readServedSkillFile: async () => undefined,
  };
  const request = {
    scope: 'project' as const,
    name: 'pdf',
    add: ['cursor' as const],
  };
  await expect(
    installStudioSkill(
      {
        catalog,
        paths: () => [],
        run: async (command) => ({ kind: 'ran', run: await bash.exec(command) }) as ExecCallOutcome,
        documents: noDocuments,
        exclusive: direct,
      },
      request,
    ),
  ).rejects.toThrow('The skill change did not apply.');
  await expect(fs.readFile('/.cursor/skills/pdf/SKILL.md')).rejects.toBeDefined();
  expect(await fs.readFile('/.cursor/skills/pdf/references')).toBe('occupied\n');
});

test('a link install refused for pointing outside the brain names the refusal the contract declares', async () => {
  const fs = new InMemoryFs();
  const bash = new Bash({ fs, cwd: '/' });
  await fs.mkdir('/.agents/skills/pdf', { recursive: true });
  await fs.writeFile('/.agents/skills/pdf/SKILL.md', '---\nname: pdf\ndescription: PDF.\n---\n');
  const source: ServedSkill = {
    name: 'pdf',
    path: '.agents/skills/pdf',
    copies: ['.agents/skills/pdf'],
    servable: true,
    description: 'PDF.',
    frontmatter: { name: 'pdf', description: 'PDF.' },
    files: [],
  };
  const catalog: SkillCatalog = {
    listServedSkills: async () => [source],
    listServedSkillsWithRevision: async () => ({ skills: [source], revision: undefined }),
    revision: async () => undefined,
    readServedSkill: async () => ({
      skill: source,
      files: [
        {
          path: storedDocumentPath('.agents/skills/pdf/SKILL.md'),
          text: '---\nname: pdf\ndescription: PDF.\n---\n',
        },
      ],
    }),
    readServedSkillFile: async () => undefined,
  };
  const refusal = await installStudioSkill(
    {
      catalog,
      paths: () => ['.agents/skills/pdf', '.agents/skills/pdf/SKILL.md'],
      run: async (command) => ({ kind: 'ran', run: await bash.exec(command) }) as ExecCallOutcome,
      documents: noDocuments,
      exclusive: direct,
      links: {
        create: async () => 'outside-project',
        remove: unexpected('link remove'),
        list: () => [],
        real: () => undefined,
        rename: unexpected('link rename'),
        repoint: unexpected('link repoint'),
      },
    },
    { scope: 'project', name: 'pdf', add: ['claude'], mode: 'link' },
  ).catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(BrainOperationError);
  expect((refusal as BrainOperationError).problem).toMatchObject({
    status: 400,
    type: 'urn:openknowledge:error:path-escape',
  });
});

test('a link install whose tool folder is a file is refused as a blocked parent folder, not as a retryable race', async () => {
  const fs = new InMemoryFs();
  const bash = new Bash({ fs, cwd: '/' });
  await fs.mkdir('/.agents/skills/pdf', { recursive: true });
  await fs.writeFile('/.agents/skills/pdf/SKILL.md', '---\nname: pdf\ndescription: PDF.\n---\n');
  await fs.mkdir('/.claude', { recursive: true });
  await fs.writeFile('/.claude/skills', 'a file\n');
  const source: ServedSkill = {
    name: 'pdf',
    path: '.agents/skills/pdf',
    copies: ['.agents/skills/pdf'],
    servable: true,
    description: 'PDF.',
    frontmatter: { name: 'pdf', description: 'PDF.' },
    files: [],
  };
  const catalog: SkillCatalog = {
    listServedSkills: async () => [source],
    listServedSkillsWithRevision: async () => ({ skills: [source], revision: undefined }),
    revision: async () => undefined,
    readServedSkill: async () => ({
      skill: source,
      files: [
        {
          path: storedDocumentPath('.agents/skills/pdf/SKILL.md'),
          text: '---\nname: pdf\ndescription: PDF.\n---\n',
        },
      ],
    }),
    readServedSkillFile: async () => undefined,
  };
  const refusal = await installStudioSkill(
    {
      catalog,
      paths: () => [
        '.agents/skills/pdf',
        '.agents/skills/pdf/SKILL.md',
        '.claude',
        '.claude/skills',
      ],
      folderPaths: () => ['.agents', '.agents/skills', '.agents/skills/pdf', '.claude'],
      run: async (command) => ({ kind: 'ran', run: await bash.exec(command) }) as ExecCallOutcome,
      documents: noDocuments,
      exclusive: direct,
      links: {
        create: async () => 'parent-not-found',
        remove: unexpected('link remove'),
        list: () => [],
        real: () => undefined,
        rename: unexpected('link rename'),
        repoint: unexpected('link repoint'),
      },
    },
    { scope: 'project', name: 'pdf', add: ['claude'], mode: 'link' },
  ).catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(BrainOperationError);
  const { problem } = refusal as BrainOperationError;
  expect(problem).toMatchObject({
    status: 409,
    type: 'urn:openknowledge:error:not-a-folder',
  });
  expect(problem.title).toContain('.claude/skills');
  expect(problem.options?.extraHeaders).toBeUndefined();
});

test('a move into .agents/skills while .agents/skills is a file is refused as a blocked parent folder and changes nothing', async () => {
  const source: ServedSkill = {
    name: 'pdf',
    path: '.claude/skills/pdf',
    copies: ['.claude/skills/pdf'],
    servable: true,
    description: 'PDF.',
    frontmatter: { name: 'pdf', description: 'PDF.' },
    files: [],
  };
  const refusal = await installStudioSkill(
    {
      catalog: {
        listServedSkills: async () => [source],
        listServedSkillsWithRevision: async () => ({ skills: [source], revision: undefined }),
        revision: async () => undefined,
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
      paths: () => [
        '.agents',
        '.agents/skills',
        '.claude',
        '.claude/skills',
        '.claude/skills/pdf',
        '.claude/skills/pdf/SKILL.md',
      ],
      folderPaths: () => ['.agents', '.claude', '.claude/skills', '.claude/skills/pdf'],
      run: unexpected('run'),
      documents: noDocuments,
      exclusive: direct,
      links: {
        create: unexpected('link create'),
        remove: unexpected('link remove'),
        list: () => [],
        real: () => undefined,
        rename: unexpected('link rename'),
        repoint: unexpected('link repoint'),
      },
    },
    { scope: 'project', name: 'pdf', source: 'agents' },
  ).catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(BrainOperationError);
  const { problem } = refusal as BrainOperationError;
  expect(problem).toMatchObject({ status: 409, type: 'urn:openknowledge:error:not-a-folder' });
  expect(problem.title).toContain('.agents/skills is a file');
});

test('host-qualified writes and installs select the named fork', async () => {
  const fs = new InMemoryFs();
  const original = '---\nname: pdf\ndescription: Original.\n---\n# Original\n';
  const fork = '---\nname: pdf\ndescription: Fork.\n---\n# Fork\n';
  for (const [folder, content] of [
    ['.agents/skills/pdf', original],
    ['.codex/skills/pdf', fork],
  ]) {
    await fs.mkdir(`/${folder}`, { recursive: true });
    await fs.writeFile(`/${folder}/SKILL.md`, content);
  }
  const bash = new Bash({ fs, cwd: '/' });
  const skills: ServedSkill[] = ['.agents/skills/pdf', '.codex/skills/pdf'].map((path) => ({
    name: 'pdf',
    path,
    copies: [path],
    servable: true,
    description: 'PDF.',
    frontmatter: { name: 'pdf', description: 'PDF.' },
    files: [{ path: `${path}/SKILL.md`, size: 1, digest: 'sha256:test' }],
  }));
  const catalog: SkillCatalog = {
    listServedSkills: async () => skills,
    listServedSkillsWithRevision: async () => ({ skills, revision: undefined }),
    revision: async () => undefined,
    readServedSkill: async (path) => {
      const skill = skills.find((skill) => skill.path === path);
      if (!skill) return undefined;
      const paths = [
        `${path}/SKILL.md`,
        ...(path.startsWith('.codex') ? [`${path}/references/notes.md`] : []),
      ];
      return {
        skill,
        files: await Promise.all(
          paths.map(async (filePath) => ({
            path: storedDocumentPath(filePath),
            text: await fs.readFile(`/${filePath}`),
          })),
        ),
      };
    },
    readServedSkillFile: async () => undefined,
  };
  const edits: string[] = [];
  const store = {
    catalog,
    paths: () => ['.agents/skills/pdf/SKILL.md', '.codex/skills/pdf/SKILL.md'],
    run: async (command: string) =>
      ({ kind: 'ran', run: await bash.exec(command) }) as ExecCallOutcome,
    documents: recordingDocuments(edits),
    exclusive: direct,
  };

  await putStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    host: 'codex',
    body: '# Edited fork\n',
    frontmatter: { name: 'pdf', description: 'Edited fork.' },
  });
  await putStudioSkillFile(store, {
    scope: 'project',
    name: 'pdf',
    host: 'codex',
    path: 'references/notes.md',
    content: '# Fork notes\n',
  });
  await installStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    host: 'codex',
    add: ['cursor'],
  });

  expect(edits).toEqual([
    `markdown .codex/skills/pdf/SKILL.md ${JSON.stringify('---\nname: pdf\ndescription: Edited fork.\n---\n# Edited fork\n')}`,
  ]);
  expect(await fs.readFile('/.agents/skills/pdf/SKILL.md')).toBe(original);
  expect(await fs.readFile('/.codex/skills/pdf/references/notes.md')).toBe('# Fork notes\n');
  expect(await fs.readFile('/.cursor/skills/pdf/SKILL.md')).toBe(
    await fs.readFile('/.codex/skills/pdf/SKILL.md'),
  );
  expect(await fs.readFile('/.cursor/skills/pdf/references/notes.md')).toBe('# Fork notes\n');
});

test.each([
  [
    'create',
    (store: StudioSkillStore) =>
      putStudioSkill(store, {
        scope: 'project',
        name: 'open-knowledge',
        frontmatter: { name: 'open-knowledge', description: 'Mine.' },
        body: '# Mine\n',
      }),
  ],
  [
    'rename onto',
    (store: StudioSkillStore) =>
      renameStudioSkill(store, { scope: 'project', fromName: 'pdf', toName: 'open-knowledge' }),
  ],
  [
    'file write',
    (store: StudioSkillStore) =>
      putStudioSkillFile(store, {
        scope: 'project',
        name: 'open-knowledge',
        path: 'notes.md',
        content: 'edited\n',
      }),
  ],
  [
    'file delete',
    (store: StudioSkillStore) =>
      deleteStudioSkillFile(store, { scope: 'project', name: 'open-knowledge', path: 'notes.md' }),
  ],
  [
    'file rename',
    (store: StudioSkillStore) =>
      renameStudioSkillFile(store, {
        scope: 'project',
        name: 'open-knowledge',
        from: 'notes.md',
        to: 'moved.md',
      }),
  ],
  [
    'install as a copy',
    (store: StudioSkillStore) =>
      installStudioSkill(store, { scope: 'project', name: 'open-knowledge', add: ['cursor'] }),
  ],
  [
    'duplicate onto',
    (store: StudioSkillStore) =>
      duplicateStudioSkill(store, {
        scope: 'project',
        name: 'pdf',
        toName: 'open-knowledge-notes',
      }),
  ],
  [
    'plain import',
    (store: StudioSkillStore) =>
      importStudioSkill(store, publicSkillFetchTransports(fetch), {
        scope: 'project',
        source: 'inline',
        skill: 'open-knowledge',
        files: [{ path: 'SKILL.md', text: '---\nname: open-knowledge\ndescription: Mine.\n---\n' }],
      }),
  ],
  [
    'rename onto the write skill',
    (store: StudioSkillStore) =>
      renameStudioSkill(store, {
        scope: 'project',
        fromName: 'pdf',
        toName: 'open-knowledge-write-skill',
      }),
  ],
  [
    'create of the write skill',
    (store: StudioSkillStore) =>
      putStudioSkill(
        { ...store, catalog: { ...store.catalog, listServedSkills: async () => [] } },
        {
          scope: 'project',
          name: 'open-knowledge-write-skill',
          frontmatter: { name: 'open-knowledge-write-skill', description: 'Mine.' },
          body: '# Mine\n',
        },
      ),
  ],
  [
    'duplicate onto the write skill',
    (store: StudioSkillStore) =>
      duplicateStudioSkill(store, {
        scope: 'project',
        name: 'pdf',
        toName: 'open-knowledge-write-skill',
      }),
  ],
])('a Studio %s naming an open-knowledge skill is refused and writes nothing', async (_, write) => {
  const { store, ran } = reservedNameRig();
  await expect(write(store)).rejects.toMatchObject({
    problem: {
      status: 400,
      title: expect.stringContaining("reserved for OpenKnowledge's own skills"),
    },
  });
  expect(ran).toEqual([]);
});

test('a Cloud brain deletes a file of an open-knowledge-write-skill it already has', async () => {
  const { store } = reservedNameRig();
  const deleted: string[] = [];
  const outcome = await deleteStudioSkillFile(
    {
      ...store,
      exclusive: direct,
      documents: {
        ...noDocuments,
        deleteFile: async (path) => {
          deleted.push(path);
          return true;
        },
      },
    },
    { scope: 'project', name: 'open-knowledge-write-skill', path: 'notes.md' },
  );
  expect({ outcome, deleted }).toEqual({
    outcome: { path: 'notes.md', existed: true, kind: 'file' },
    deleted: ['.agents/skills/open-knowledge-write-skill/notes.md'],
  });
});

function reservedNameRig() {
  const skills: ServedSkill[] = ['pdf', 'open-knowledge', 'open-knowledge-write-skill'].map(
    (name) => ({
      name,
      path: `.agents/skills/${name}`,
      copies: [`.agents/skills/${name}`],
      servable: true,
      description: `${name}.`,
      frontmatter: { name, description: `${name}.` },
      files: [
        { path: `.agents/skills/${name}/SKILL.md`, size: 1, digest: 'sha256:test' },
        { path: `.agents/skills/${name}/notes.md`, size: 1, digest: 'sha256:test' },
      ],
    }),
  );
  const ran: string[] = [];
  const store: StudioSkillStore = {
    catalog: {
      listServedSkills: async (filter) =>
        skills.filter((skill) => filter?.name === undefined || skill.name === filter.name),
      readServedSkill: async (path) => {
        const skill = skills.find((candidate) => candidate.path === path);
        return (
          skill && {
            skill,
            files: skill.files.map((file) => ({
              path: storedDocumentPath(file.path),
              text: 'x',
            })),
          }
        );
      },
      readServedSkillFile: async () => undefined,
    },
    paths: () => skills.flatMap((skill) => skill.files.map((file) => file.path)),
    run: async (command) => {
      ran.push(command);
      return { kind: 'ran', run: { exitCode: 0, stdout: '', stderr: '' } } as ExecCallOutcome;
    },
  };
  return { store, ran };
}

function documentRig(
  fail?: { readonly step: string; readonly error: unknown },
  queue: 'open' | 'full' = 'open',
  unreadable: ReadonlySet<string> = new Set(),
) {
  const copies = ['.agents/skills/pdf', '.claude/skills/pdf', '.cursor/skills/pdf'];
  const skill: ServedSkill = {
    name: 'pdf',
    path: copies[0] ?? '',
    copies,
    servable: true,
    description: 'PDF.',
    frontmatter: { name: 'pdf', description: 'PDF.' },
    files: copies.map((folder) => ({ path: `${folder}/SKILL.md`, size: 1, digest: 'sha256:x' })),
  };
  const steps: string[] = [];
  const placements: string[] = [];
  let turn = false;
  const exclusive: StudioSkillStore['exclusive'] = (write) => {
    if (queue === 'full') return undefined;
    turn = true;
    return write().finally(() => {
      turn = false;
    });
  };
  const store = {
    catalog: {
      listServedSkills: async (filter?: { readonly name: string }) =>
        filter === undefined || filter.name === skill.name ? [skill] : [],
      listServedSkillsWithRevision: async () => ({ skills: [skill], revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
    paths: () => [
      ...copies.map((folder) => `${folder}/SKILL.md`),
      '.agents/skills/pdf/references/a.md',
    ],
    run: async (_command: string, summary: string): Promise<ExecCallOutcome> => {
      steps.push(turn ? `exec inside a queue turn (${summary})` : `exec (${summary})`);
      return { kind: 'ran', run: { exitCode: 0 } } as ExecCallOutcome;
    },
    documents: recordingDocuments(steps, fail, () => turn, unreadable),
    exclusive,
    copies: {
      record: async (name: string, paths: readonly string[]) => {
        placements.push(`record ${name} ${paths.join(',')}`);
      },
      forget: async (name: string, paths?: readonly string[]) => {
        placements.push(`forget ${name} ${paths?.join(',')}`);
      },
    },
  };
  return { store, steps, placements, skill };
}

const move = (host: string) =>
  `rename .${host}/skills/pdf -> .${host}/skills/pdf-forms (skill-rename: pdf -> pdf-forms)`;
const patch = (host: string, extra = '') =>
  `patch .${host}/skills/pdf-forms/SKILL.md {"name":"pdf-forms"${extra}}`;

test('rename moves each copy folder, then renames that copy in its frontmatter', async () => {
  const { store, steps, placements } = documentRig();
  expect(
    await renameStudioSkill(store, { scope: 'project', fromName: 'pdf', toName: 'pdf-forms' }),
  ).toEqual({
    from: '.agents/skills/pdf',
    to: '.agents/skills/pdf-forms',
    committed: true,
    warnings: [],
  });
  expect(steps).toEqual([
    move('agents'),
    patch('agents'),
    move('claude'),
    patch('claude'),
    move('cursor'),
    patch('cursor'),
  ]);
  expect(placements).toEqual([
    'forget pdf .agents/skills/pdf,.claude/skills/pdf,.cursor/skills/pdf',
    'record pdf-forms .claude/skills/pdf-forms,.cursor/skills/pdf-forms',
  ]);
});

test('rename carries a requested description and body onto every copy', async () => {
  const { store, steps } = documentRig();
  await renameStudioSkill(store, {
    scope: 'project',
    fromName: 'pdf',
    toName: 'pdf-forms',
    frontmatter: { name: 'pdf-forms', description: 'Fill PDF forms.' },
    body: '# Forms\n',
  });
  expect(steps.slice(0, 3)).toEqual([
    move('agents'),
    patch('agents', ',"description":"Fill PDF forms."'),
    'markdown .agents/skills/pdf-forms/SKILL.md "# Forms\\n"',
  ]);
  expect(steps).toHaveLength(9);
});

test('a rename names the pages whose links to the skill were left alone, grouped by reason', async () => {
  const { store, steps } = documentRig();
  const busy = Array.from({ length: 12 }, (_, index) => ({
    path: `notes/busy-${String(index).padStart(2, '0')}.md`,
    reason: 'changing' as const,
  }));
  const documents: StudioSkillDocuments = {
    ...store.documents,
    renameFolder: async (from, to, summary) => {
      await store.documents.renameFolder(from, to, summary);
      if (from !== '.claude/skills/pdf') return { skipped: [] };
      return {
        skipped: [...busy, { path: 'notes/stale‮.md', reason: 'unreadable' }],
        notRewritten: { reason: 'storage_full', message: 'no room' },
      };
    },
  };

  const renamed = await renameStudioSkill(
    { ...store, documents },
    { scope: 'project', fromName: 'pdf', toName: 'pdf-forms' },
  );

  expect(renamed).toEqual({
    from: '.agents/skills/pdf',
    to: '.agents/skills/pdf-forms',
    committed: true,
    warnings: [
      {
        code: 'skill_links_not_rewritten',
        detail:
          'notes/busy-00.md, notes/busy-01.md, notes/busy-02.md, notes/busy-03.md, notes/busy-04.md, notes/busy-05.md, notes/busy-06.md, notes/busy-07.md, notes/busy-08.md, notes/busy-09.md and 2 more still link .claude/skills/pdf because the document kept changing while the move ran. Fix their links by hand.',
      },
      {
        code: 'skill_links_not_rewritten',
        detail:
          'notes/stale\\u202e.md still links .claude/skills/pdf because the document could not be read. Fix its links by hand.',
      },
      {
        code: 'skill_links_not_rewritten',
        detail:
          'Links to .claude/skills/pdf from other pages were not rewritten because the brain has run out of storage space. Fix them by hand.',
      },
    ],
  });
  expect(steps).toHaveLength(6);
});

test('a rename whose import record cannot be moved still renames and says so', async () => {
  const brainDir = mkdtempSync(join(tmpdir(), 'ok-studio-rename-lock-'));
  try {
    mkdirSync(dirname(skillsLockPath(brainDir)), { recursive: true });
    writeFileSync(skillsLockPath(brainDir), '{ not json');
    const { store, steps } = documentRig();
    const provenance = studioSkillProvenanceHost(
      createSkillProvenance({
        projectDir: brainDir,
        contentDir: brainDir,
        skillsHome: join(brainDir, 'home'),
        pluginSkillsByName: () => new Map(),
        log: getLogger('studio-writes-test'),
      }),
    ).forStore({
      catalog: store.catalog,
      readStoredHead: unexpected('head'),
      importedBy: 'test-writer',
      authority: async () => undefined,
    });

    const renamed = await renameStudioSkill(
      { ...store, provenance },
      { scope: 'project', fromName: 'pdf', toName: 'pdf-forms' },
    );

    expect(renamed).toMatchObject({ to: '.agents/skills/pdf-forms', committed: true });
    expect(renamed.warnings).toEqual([
      {
        code: 'skill_import_record_not_moved',
        detail: expect.stringContaining('import record could not be moved'),
      },
    ]);
    expect(steps).toHaveLength(6);
    expect(readFileSync(skillsLockPath(brainDir), 'utf-8')).toBe('{ not json');
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
});

test('a copy whose frontmatter cannot be read still moves, keeps its frontmatter and is named in a warning', async () => {
  const { store, steps, placements } = documentRig(
    undefined,
    'open',
    new Set(['.claude/skills/pdf-forms/SKILL.md']),
  );
  expect(
    await renameStudioSkill(store, { scope: 'project', fromName: 'pdf', toName: 'pdf-forms' }),
  ).toEqual({
    from: '.agents/skills/pdf',
    to: '.agents/skills/pdf-forms',
    committed: true,
    warnings: [
      {
        code: 'skill_frontmatter_not_updated',
        detail:
          '.claude/skills/pdf-forms/SKILL.md has frontmatter that could not be read, so its name was left as it was.',
      },
    ],
  });
  expect(steps).toEqual([
    move('agents'),
    patch('agents'),
    move('claude'),
    patch('claude'),
    move('cursor'),
    patch('cursor'),
  ]);
  expect(placements).toHaveLength(2);
});

test('a rename carrying frontmatter and body rewrites a copy whose frontmatter cannot be read', async () => {
  const { store, steps } = documentRig(
    undefined,
    'open',
    new Set(['.claude/skills/pdf-forms/SKILL.md']),
  );
  const result = await renameStudioSkill(store, {
    scope: 'project',
    fromName: 'pdf',
    toName: 'pdf-forms',
    frontmatter: { name: 'pdf-forms', description: 'Fill PDF forms.' },
    body: '# Forms\n',
  });
  expect(result.warnings).toEqual([]);
  expect(steps.slice(3, 6)).toEqual([
    move('claude'),
    patch('claude', ',"description":"Fill PDF forms."'),
    `markdown .claude/skills/pdf-forms/SKILL.md ${JSON.stringify('---\nname: pdf-forms\ndescription: Fill PDF forms.\n---\n# Forms\n')}`,
  ]);
});

test('a refusal before any folder moved passes through untouched', async () => {
  const refusal = operationProblem(
    409,
    'document-already-exists',
    'The new skill folder already exists.',
  );
  const { store, steps, placements } = documentRig({ step: move('agents'), error: refusal });
  await expect(
    renameStudioSkill(store, { scope: 'project', fromName: 'pdf', toName: 'pdf-forms' }),
  ).rejects.toBe(refusal);
  expect(steps).toEqual([move('agents')]);
  expect(placements).toEqual([]);
});

test('a copy that cannot move after another moved reports a partial rename', async () => {
  const { store, placements } = documentRig({
    step: move('claude'),
    error: operationProblem(409, 'document-already-exists', 'The new skill folder already exists.'),
  });
  const error = await renameStudioSkill(store, {
    scope: 'project',
    fromName: 'pdf',
    toName: 'pdf-forms',
  }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(BrainOperationError);
  expect((error as BrainOperationError).problem).toEqual({
    status: 500,
    type: 'urn:openknowledge:error:internal',
    title:
      'Skill renamed to "pdf-forms" in only some of its folders; .claude/skills/pdf, .cursor/skills/pdf kept the old name.',
    options: {
      detail: 'The new skill folder already exists.',
      extensions: {
        committed: true,
        renamed: [{ fromPath: '.agents/skills/pdf', toPath: '.agents/skills/pdf-forms' }],
        stranded: ['.claude/skills/pdf', '.cursor/skills/pdf'],
      },
    },
  });
  expect(placements).toEqual([]);
});

test('a frontmatter update that fails after every folder moved names the mismatch', async () => {
  const { store } = documentRig({ step: patch('cursor'), error: new Error('socket closed') });
  const error = await renameStudioSkill(store, {
    scope: 'project',
    fromName: 'pdf',
    toName: 'pdf-forms',
  }).catch((caught: unknown) => caught);
  expect((error as BrainOperationError).problem).toMatchObject({
    status: 500,
    title:
      'Skill renamed to "pdf-forms", but updating its SKILL.md failed — its name frontmatter may not match the new directory.',
    options: { detail: 'socket closed', extensions: { committed: true, stranded: [] } },
  });
});

const removal = (host: string) => `delete .${host}/skills/pdf (skill-delete: pdf)`;

test('delete removes every copy folder through the document store, then forgets the copies', async () => {
  const { store, steps, placements } = documentRig();
  expect(await deleteStudioSkill(store, { scope: 'project', name: 'pdf' })).toEqual({
    existed: true,
    path: '.agents/skills/pdf',
    warnings: [],
  });
  expect(steps).toEqual([removal('agents'), removal('claude'), removal('cursor')]);
  expect(placements).toEqual([
    'forget pdf .agents/skills/pdf,.claude/skills/pdf,.cursor/skills/pdf',
  ]);
});

test.each([
  ['open-knowledge-write-skill', ['.agents/skills/open-knowledge-write-skill']],
  ['open-knowledge', ['.agents/skills/open-knowledge', '.claude/skills/open-knowledge']],
] as const)('delete of %s without a host removes the folders of %j', async (name, removed) => {
  const { store, steps } = documentRig();
  const named = (folder: string): ServedSkill => ({
    name,
    path: folder,
    copies: [folder],
    servable: true,
    description: 'Skill.',
    frontmatter: { name, description: 'Skill.' },
    files: [{ path: `${folder}/SKILL.md`, size: 1, digest: 'sha256:x' }],
  });
  const pair = [named(`.agents/skills/${name}`), named(`.claude/skills/${name}`)];
  const withPair: StudioSkillStore = {
    ...store,
    catalog: {
      ...store.catalog,
      listServedSkills: async (filter?: { readonly name: string }) =>
        filter === undefined || filter.name === name ? pair : [],
    },
  };

  await deleteStudioSkill(withPair, { scope: 'project', name });

  expect(steps.filter((step) => step.startsWith('delete '))).toEqual(
    removed.map((folder) => `delete ${folder} (skill-delete: ${name})`),
  );
});

test('a delete of one copy leaves the other real folders and says which', async () => {
  const { store, steps, placements } = documentRig();
  expect(
    await deleteSkillCopy(store, 'pdf', {
      folder: '.agents/skills/pdf',
      id: 'id:.agents/skills/pdf',
    }),
  ).toEqual({
    existed: true,
    deletion: { ok: true, trashEntryId: 'trash:.agents/skills/pdf' },
    keptWarnings: [
      'pdf still exists in .claude/skills; it was made outside the skills API and was not deleted.',
      'pdf still exists in .cursor/skills; it was made outside the skills API and was not deleted.',
    ],
  });
  expect(steps).toEqual([removal('agents')]);
  expect(placements).toEqual(['forget pdf .agents/skills/pdf']);
});

test('a delete of a name the brain does not hold reports that nothing existed', async () => {
  const { store, steps } = documentRig();
  expect(
    await deleteSkillCopy(store, 'ghost', {
      folder: '.agents/skills/ghost',
      id: 'id:.agents/skills/ghost',
    }),
  ).toEqual({
    existed: false,
    keptWarnings: [],
  });
  expect(steps).toEqual([]);
});

test('a delete of a folder that holds no copy of the skill deletes nothing', async () => {
  const { store, steps } = documentRig();
  expect(await deleteSkillCopy(store, 'pdf', { folder: 'notes', id: 'id:notes' })).toEqual({
    existed: false,
    keptWarnings: [],
  });
  expect(await deleteSkillCopy(store, 'pdf', undefined)).toEqual({
    existed: false,
    keptWarnings: [],
  });
  expect(steps).toEqual([]);
});

test('a delete by folder ID hands the links into that folder to the delete itself', async () => {
  const { store } = documentRig();
  const handed: unknown[] = [];
  const alias = { path: 'notes/pdf', target: '../.agents/skills/pdf' };
  const linked = {
    ...store,
    links: {
      create: unexpected('link create'),
      remove: unexpected('link remove'),
      list: () => [alias],
      real: () => undefined,
      rename: unexpected('link rename'),
      repoint: unexpected('link repoint'),
    },
    documents: {
      ...store.documents,
      deleteFolder: async (folder: string, summary: string, options?: SkillFolderDeleteOptions) => {
        handed.push(options?.symlinksToRemove);
        return store.documents.deleteFolder(folder, summary, options);
      },
    },
  };
  expect(
    await deleteSkillCopy(linked, 'pdf', { folder: '.agents/skills/pdf', id: 'id:replaced' }),
  ).toEqual({ existed: false, keptWarnings: [] });
  expect(handed).toEqual([[alias]]);
});

test('a delete whose folder ID no longer matches the folder at that path deletes nothing', async () => {
  const { store, steps, placements } = documentRig();
  expect(
    await deleteSkillCopy(store, 'pdf', { folder: '.agents/skills/pdf', id: 'id:replaced' }),
  ).toEqual({ existed: false, keptWarnings: [] });
  expect({ steps, placements }).toEqual({ steps: [], placements: [] });
});

test('a rename of the preferred copy leaves the other real folders under the old name', async () => {
  const { store, steps } = documentRig();
  expect(
    await renameStudioSkill(
      store,
      { scope: 'project', fromName: 'pdf', toName: 'pdf-forms' },
      { preferredFolderOnly: true },
    ),
  ).toEqual({
    from: '.agents/skills/pdf',
    to: '.agents/skills/pdf-forms',
    committed: true,
    warnings: [
      {
        code: 'skill_copy_kept',
        detail:
          'pdf still exists in .claude/skills; it was made outside the skills API and was not renamed.',
      },
      {
        code: 'skill_copy_kept',
        detail:
          'pdf still exists in .cursor/skills; it was made outside the skills API and was not renamed.',
      },
    ],
  });
  expect(steps).toEqual([move('agents'), patch('agents')]);
});

function forkRig() {
  const { store, steps } = documentRig();
  const copy = (folder: string, description: string): ServedSkill => ({
    name: 'pdf',
    path: folder,
    copies: [folder],
    servable: true,
    description,
    frontmatter: { name: 'pdf', description },
    files: [{ path: `${folder}/SKILL.md`, size: 1, digest: `sha256:${folder}` }],
  });
  const forks = [copy('.agents/skills/pdf', 'Ours.'), copy('.claude/skills/pdf', 'Theirs.')];
  const linked: string[] = [];
  const links: StudioSkillLinks = {
    create: async (path, target) => {
      linked.push(`${path} -> ${target}`);
      return undefined;
    },
    remove: unexpected('link remove'),
    list: () => [],
    real: () => undefined,
    rename: unexpected('link rename'),
    repoint: unexpected('link repoint'),
  };
  const withForks = (skills: ServedSkill[], withLinks = true) => ({
    ...store,
    ...(withLinks ? { links } : {}),
    paths: () => ['.claude/skills'],
    catalog: {
      ...store.catalog,
      listServedSkills: async (filter?: { readonly name: string }) =>
        filter === undefined || filter.name === 'pdf' ? skills : [],
    },
  });
  return { steps, linked, forks, withForks, links, copy };
}

test.each([
  [
    'the .agents skills folder is a link',
    { list: () => [{ path: '.agents/skills', target: '../shared-skills' }] },
    ['.claude/skills', '.cursor/skills'],
    {
      type: 'urn:openknowledge:error:skill-folder-linked',
      options: { extensions: { link: '.agents/skills', target: '../shared-skills' } },
    },
  ],
  [
    'something that is not a skill holds the destination',
    {},
    ['.claude/skills', '.cursor/skills', '.agents/skills/pdf/notes.txt'],
    { type: 'urn:openknowledge:error:document-already-exists' },
  ],
])(
  'resolving a fork for a copy outside .agents is refused before any copy is trashed when %s',
  async (_, linkState, paths, refused) => {
    const { steps, linked, links, copy, withForks } = forkRig();
    const store = {
      ...withForks([copy('.claude/skills/pdf', 'Ours.'), copy('.cursor/skills/pdf', 'Theirs.')]),
      links: { ...links, ...linkState },
      paths: () => paths,
    };
    const error = await resolveStudioSkillFork(store, { name: 'pdf', keep: 'claude' }).catch(
      (caught: unknown) => caught,
    );
    expect((error as ProjectOperationError).problem).toMatchObject({ status: 409, ...refused });
    expect([steps, linked]).toEqual([[], []]);
  },
);

test('a fork whose kept copy cannot move after the other copy was trashed reports the committed change and the trash entry', async () => {
  const { steps, links, copy, withForks } = forkRig();
  const store = {
    ...withForks([copy('.claude/skills/pdf', 'Ours.'), copy('.cursor/skills/pdf', 'Theirs.')]),
    links: {
      ...links,
      list: () =>
        steps.length === 0 ? [] : [{ path: '.agents/skills', target: '../shared-skills' }],
    },
  };
  const error = await resolveStudioSkillFork(store, { name: 'pdf', keep: 'claude' }).catch(
    (caught: unknown) => caught,
  );
  expect(steps).toEqual(['delete .cursor/skills/pdf (skill-resolve-fork: pdf keeps claude)']);
  expect(error).toBeInstanceOf(CommittedChangeError);
  const failure = error as CommittedChangeError;
  expect(failure.extensions).toMatchObject({
    committed: true,
    trashEntryIds: ['trash:.cursor/skills/pdf'],
  });
  const { problem } = failure.cause as BrainOperationError;
  expect(problem).toMatchObject({ status: 409, options: { extensions: { committed: true } } });
  expect(problem.title).toContain('trash:.cursor/skills/pdf');
  expect(problem.title).toContain('still in .claude/skills/pdf');
  expect(problem.title).toContain('brains_skills_moveToAgents');
  expect(problem.title).toContain('.cursor/skills/pdf still needs a link to .agents/skills/pdf');
  expect(problem.title).toContain('brains_trash_restore');
});

test('a fork whose copy records cannot be cleared after the other copy was trashed reports the committed change and the trash entry', async () => {
  const { steps, linked, forks, withForks } = forkRig();
  const base = withForks(forks);
  const store = {
    ...base,
    copies: {
      ...base.copies,
      forget: async () => {
        throw new Error('placements unreadable');
      },
    },
  };
  const error = await resolveStudioSkillFork(store, { name: 'pdf', keep: 'agents' }).catch(
    (caught: unknown) => caught,
  );
  expect(steps).toEqual(['delete .claude/skills/pdf (skill-resolve-fork: pdf keeps agents)']);
  expect(linked).toEqual([]);
  expect(error).toBeInstanceOf(CommittedChangeError);
  const failure = error as CommittedChangeError;
  expect(failure.extensions).toMatchObject({
    committed: true,
    trashEntryIds: ['trash:.claude/skills/pdf'],
  });
  const { title } = (failure.cause as BrainOperationError).problem;
  expect(title).toContain('.claude/skills/pdf still needs a link to .agents/skills/pdf');
  expect(title).toContain('brains_trash_restore');
  expect(title).not.toContain('brains_skills_moveToAgents');
});

test('a fork whose second losing copy cannot be trashed reports the trash entry of the first', async () => {
  const { steps, copy, withForks } = forkRig();
  const base = withForks([
    copy('.agents/skills/pdf', 'Ours.'),
    copy('.claude/skills/pdf', 'Theirs.'),
    copy('.cursor/skills/pdf', 'Others.'),
  ]);
  const store = {
    ...base,
    documents: {
      ...base.documents,
      deleteFolder: async (folder: string, summary: string, options?: SkillFolderDeleteOptions) => {
        if (folder === '.cursor/skills/pdf') throw new Error('disk full');
        return base.documents.deleteFolder(folder, summary, options);
      },
    },
  };
  const error = await resolveStudioSkillFork(store, { name: 'pdf', keep: 'agents' }).catch(
    (caught: unknown) => caught,
  );
  expect(steps).toEqual(['delete .claude/skills/pdf (skill-resolve-fork: pdf keeps agents)']);
  expect((error as BrainOperationError).problem.options?.extensions).toMatchObject({
    committed: true,
    deleted: ['.claude/skills/pdf'],
    trashEntryIds: ['trash:.claude/skills/pdf'],
  });
});

test('resolving a fork keeps a copy when .agents/skills/pdf is a link to the copy that loses', async () => {
  const { steps, linked, links, copy, withForks } = forkRig();
  const claude = copy('.claude/skills/pdf', 'Theirs.');
  const cursor = copy('.cursor/skills/pdf', 'Ours.');
  const base = withForks([claude, cursor]);
  const trashed = () => steps.length > 0;
  const commands: string[] = [];
  const store = {
    ...base,
    catalog: {
      ...base.catalog,
      listServedSkills: async () => (trashed() ? [cursor] : [claude, cursor]),
    },
    documentPaths: () => [],
    readStoredHead: unexpected('stored head read'),
    run: async (command: string) => {
      commands.push(command);
      return { kind: 'ran', run: { exitCode: 0 } } as ExecCallOutcome;
    },
    links: {
      ...links,
      list: () => [{ path: '.agents/skills/pdf', target: '../../.claude/skills/pdf' }],
      real: (path: string) =>
        path === '.agents/skills/pdf' && !trashed() ? '.claude/skills/pdf' : undefined,
    },
  };
  const resolved = await resolveStudioSkillFork(store, { name: 'pdf', keep: 'cursor' }).catch(
    (caught: unknown) => caught,
  );
  expect(resolved).toEqual({ trashEntryIds: ['trash:.claude/skills/pdf'], warnings: [] });
  expect(steps).toEqual(['delete .claude/skills/pdf (skill-resolve-fork: pdf keeps cursor)']);
  expect(commands.join('\n')).toContain(
    "rm '.agents/skills/pdf'\nmv '.cursor/skills/pdf' '.agents/skills/pdf'",
  );
  expect(linked).toEqual(['.claude/skills/pdf -> ../../.agents/skills/pdf']);
});

test('resolving a fork for the .agents copy trashes the other copy and links it', async () => {
  const { steps, linked, forks, withForks } = forkRig();
  expect(await resolveStudioSkillFork(withForks(forks), { name: 'pdf', keep: 'agents' })).toEqual({
    trashEntryIds: ['trash:.claude/skills/pdf'],
    warnings: [],
  });
  expect(steps).toEqual(['delete .claude/skills/pdf (skill-resolve-fork: pdf keeps agents)']);
  expect(linked).toEqual(['.claude/skills/pdf -> ../../.agents/skills/pdf']);
});

test.each([
  ['no skill of that name', [] as number[], 'agents', 404, undefined],
  ['a skill with one copy', [0], 'agents', 409, 'urn:openknowledge:error:not-forked'],
  ['a folder that holds no copy', [0, 1], 'cursor', 400, undefined],
])(
  'resolving a fork for %s is refused and changes nothing',
  async (_, held, keep, status, type) => {
    const { steps, linked, forks, withForks } = forkRig();
    const error = await resolveStudioSkillFork(
      withForks(held.flatMap((index) => forks[index] ?? [])),
      { name: 'pdf', keep },
    ).catch((caught: unknown) => caught);
    expect((error as ProjectOperationError).problem).toMatchObject({
      status,
      ...(type === undefined ? {} : { type }),
    });
    expect([steps, linked]).toEqual([[], []]);
  },
);

test('a brain without link support refuses to resolve a fork', async () => {
  const { steps, forks, withForks } = forkRig();
  await expect(
    resolveStudioSkillFork(withForks(forks, false), { name: 'pdf', keep: 'agents' }),
  ).rejects.toMatchObject({ problem: { status: 400 } });
  expect(steps).toEqual([]);
});

test('a copy that cannot be deleted after another was reports a partial delete', async () => {
  const { store, placements } = documentRig({
    step: removal('claude'),
    error: new Error('store unavailable'),
  });
  const error = await deleteStudioSkill(store, { scope: 'project', name: 'pdf' }).catch(
    (caught: unknown) => caught,
  );
  expect((error as BrainOperationError).problem).toEqual({
    status: 500,
    type: 'urn:openknowledge:error:internal',
    title:
      'Skill "pdf" was deleted from only some of its folders; .claude/skills/pdf, .cursor/skills/pdf still has it.',
    options: {
      detail: 'store unavailable',
      extensions: {
        committed: true,
        deleted: ['.agents/skills/pdf'],
        kept: ['.claude/skills/pdf', '.cursor/skills/pdf'],
        trashEntryIds: ['trash:.agents/skills/pdf'],
      },
    },
  });
  expect(placements).toEqual([]);
});

test('a delete whose link removal fails keeps the skill, so a retry removes the link and the skill', async () => {
  const { store, steps, skill } = documentRig();
  let held = [{ path: '.codex/skills/pdf', target: '../../.agents/skills/pdf' }];
  let refusals = 1;
  const deletedAll = () => steps.includes(removal('agents'));
  const links: StudioSkillLinks = {
    create: unexpected('link create'),
    remove: async (path) => {
      if (refusals-- > 0) throw new Error('catalog busy');
      held = held.filter((link) => link.path !== path);
      return true;
    },
    list: () => held,
    real: () => undefined,
    rename: unexpected('link rename'),
    repoint: unexpected('link repoint'),
  };
  const withLinks = {
    ...store,
    links,
    catalog: {
      ...store.catalog,
      listServedSkills: async () => (deletedAll() ? [] : [skill]),
    },
  };

  await expect(deleteStudioSkill(withLinks, { scope: 'project', name: 'pdf' })).rejects.toThrow(
    'catalog busy',
  );
  expect(deletedAll()).toBe(false);
  expect(await deleteStudioSkill(withLinks, { scope: 'project', name: 'pdf' })).toEqual({
    existed: true,
    path: '.agents/skills/pdf',
    warnings: [],
  });
  expect(held).toEqual([]);
  expect(deletedAll()).toBe(true);
});

test('a delete that fails after removing links restores every removed link and names the ones it could not', async () => {
  const { store } = documentRig({
    step: removal('agents'),
    error: new Error('store unavailable'),
  });
  const target = '../../.agents/skills/pdf';
  let held = ['.codex/skills/pdf', '.gemini/skills/pdf', '.windsurf/skills/pdf', '.pi/skills/pdf'];
  const created: string[] = [];
  const links: StudioSkillLinks = {
    create: async (path) => {
      created.push(path);
      if (path === '.codex/skills/pdf') return 'name-taken';
      if (path === '.gemini/skills/pdf') throw new Error('lease lost');
      held = [...held, path];
      return undefined;
    },
    remove: async (path) => {
      const present = path !== '.pi/skills/pdf';
      held = held.filter((entry) => entry !== path);
      return present;
    },
    list: () => held.map((path) => ({ path, target })),
    real: () => undefined,
    rename: unexpected('link rename'),
    repoint: unexpected('link repoint'),
  };

  const error = await deleteStudioSkill(
    { ...store, links },
    { scope: 'project', name: 'pdf' },
  ).catch((caught: unknown) => caught);
  expect(created).toEqual(['.codex/skills/pdf', '.gemini/skills/pdf', '.windsurf/skills/pdf']);
  expect(held).toEqual(['.windsurf/skills/pdf']);
  expect((error as BrainOperationError).problem).toEqual({
    status: 500,
    type: 'urn:openknowledge:error:internal',
    title:
      'Skill "pdf" was not deleted. The links .codex/skills/pdf, .gemini/skills/pdf were removed and could not be restored.',
    options: {
      detail: 'store unavailable',
      extensions: {
        committed: true,
        deleted: [],
        kept: ['.agents/skills/pdf', '.claude/skills/pdf', '.cursor/skills/pdf'],
        lostLinks: ['.codex/skills/pdf', '.gemini/skills/pdf'],
      },
    },
  });
});

test('a file rename names the pages whose links to the file were left alone, grouped by reason', async () => {
  const { store, steps } = documentRig();
  const documents: StudioSkillDocuments = {
    ...store.documents,
    renameFile: async (from, to, summary) => {
      await store.documents.renameFile(from, to, summary);
      return {
        skipped: [
          { path: 'notes/busy.md', reason: 'changing' },
          { path: 'notes/locked.md', reason: 'too_large' },
          { path: 'notes/held.md', reason: 'changing' },
        ],
        notRewritten: { reason: 'storage_refused', message: 'lease moved' },
      };
    },
  };

  const renamed = await renameStudioSkillFile(
    { ...store, documents },
    { scope: 'project', name: 'pdf', from: 'references/a.md', to: 'references/b.md' },
  );

  expect(renamed).toEqual({
    from: 'references/a.md',
    to: 'references/b.md',
    warnings: [
      {
        code: 'skill_links_not_rewritten',
        detail:
          'notes/busy.md, notes/held.md still link .agents/skills/pdf/references/a.md because the document kept changing while the move ran. Fix their links by hand.',
      },
      {
        code: 'skill_links_not_rewritten',
        detail:
          'notes/locked.md still links .agents/skills/pdf/references/a.md because the rewrite would take the document past the document size limit. Fix its links by hand.',
      },
      {
        code: 'skill_links_not_rewritten',
        detail:
          'Links to .agents/skills/pdf/references/a.md from other pages were not rewritten because storage stopped accepting writes for the brain. Fix them by hand.',
      },
    ],
  });
  expect(steps).toEqual([
    'rename file .agents/skills/pdf/references/a.md -> .agents/skills/pdf/references/b.md (skill-file-rename: .agents/skills/pdf/references/a.md -> .agents/skills/pdf/references/b.md)',
  ]);
});

test('file rename and delete address the bundle file by its full path', async () => {
  const { store, steps } = documentRig();
  expect(
    await renameStudioSkillFile(store, {
      scope: 'project',
      name: 'pdf',
      from: 'references/a.md',
      to: 'notes/b.txt',
    }),
  ).toEqual({ from: 'references/a.md', to: 'notes/b.txt' });
  expect(
    await deleteStudioSkillFile(store, { scope: 'project', name: 'pdf', path: 'references/a.md' }),
  ).toEqual({ path: 'references/a.md', existed: true, kind: 'reference' });
  expect(
    await deleteStudioSkillFile(store, { scope: 'project', name: 'pdf', path: 'references/z.md' }),
  ).toEqual({ path: 'references/z.md', existed: false, kind: 'reference' });
  expect(steps).toEqual([
    'rename file .agents/skills/pdf/references/a.md -> .agents/skills/pdf/notes/b.txt (skill-file-rename: .agents/skills/pdf/references/a.md -> .agents/skills/pdf/notes/b.txt)',
    'delete file .agents/skills/pdf/references/a.md (skill-file-delete: .agents/skills/pdf/references/a.md)',
  ]);
});

test('a delete records its normalized summary, and a blank one keeps the default message', async () => {
  const { store, steps } = documentRig();
  await deleteStudioSkillFile(store, {
    scope: 'project',
    name: 'pdf',
    path: 'references/a.md',
    summary: 'Drop the\nstale reference',
  });
  await deleteStudioSkill(store, { scope: 'project', name: 'pdf', summary: '   ' });
  expect(steps).toEqual([
    'delete file .agents/skills/pdf/references/a.md (Drop the stale reference)',
    removal('agents'),
    removal('claude'),
    removal('cursor'),
  ]);
});

test('install removes a copy through the document store and copies new ones with exec', async () => {
  const { store, steps, placements } = documentRig();
  store.catalog.readServedSkill = async () => ({
    skill: (await store.catalog.listServedSkills())[0] as ServedSkill,
    files: [{ path: '.agents/skills/pdf/SKILL.md', text: '---\nname: pdf\n---\n' }],
  });
  await installStudioSkill(store, { scope: 'project', name: 'pdf', targets: ['agents', 'codex'] });
  expect(steps).toEqual([
    'exec (skill-install: pdf)',
    'delete .claude/skills/pdf for good (skill-install: pdf)',
    'delete .cursor/skills/pdf for good (skill-install: pdf)',
  ]);
  expect(placements).toEqual([
    'record pdf .codex/skills/pdf',
    'forget pdf .claude/skills/pdf,.cursor/skills/pdf',
  ]);
});

test('a Studio install refuses a host folder that already holds files that are not a copy of the skill, and writes nothing', async () => {
  const { store, steps, placements } = documentRig();
  const paths = store.paths;
  store.paths = () => [...paths(), '.codex/skills/pdf/SKILL.md'];
  store.catalog.readServedSkill = async () => ({
    skill: (await store.catalog.listServedSkills())[0] as ServedSkill,
    files: [{ path: '.agents/skills/pdf/SKILL.md', text: '---\nname: pdf\n---\n' }],
  });
  await expect(
    installStudioSkill(store, { scope: 'project', name: 'pdf', add: ['codex'] }),
  ).rejects.toMatchObject({
    problem: {
      status: 409,
      title: '.codex/skills/pdf already holds a different skill named pdf.',
    },
  });
  expect(steps).toEqual([]);
  expect(placements).toEqual([]);
});

test('an install whose removal fails after the new copy landed reports both', async () => {
  const { store, placements } = documentRig({
    step: 'delete .claude/skills/pdf for good (skill-install: pdf)',
    error: new Error('store unavailable'),
  });
  store.catalog.readServedSkill = async () => ({
    skill: (await store.catalog.listServedSkills())[0] as ServedSkill,
    files: [{ path: '.agents/skills/pdf/SKILL.md', text: '---\nname: pdf\n---\n' }],
  });
  const error = await installStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    targets: ['agents', 'codex'],
  }).catch((caught: unknown) => caught);
  expect((error as BrainOperationError).problem).toEqual({
    status: 500,
    type: 'urn:openknowledge:error:internal',
    title:
      'Skill "pdf" was copied to .codex/skills/pdf, but .claude/skills/pdf, .cursor/skills/pdf still has it.',
    options: {
      detail: 'store unavailable',
      extensions: {
        committed: true,
        deleted: [],
        kept: ['.claude/skills/pdf', '.cursor/skills/pdf'],
        added: ['.codex/skills/pdf'],
      },
    },
  });
  expect(placements).toEqual(['record pdf .codex/skills/pdf']);
});

test('a document write the brain queue refuses is a retryable 503 and changes nothing', async () => {
  const { store, steps, placements } = documentRig(undefined, 'full');
  const refusals = await Promise.all(
    [
      deleteStudioSkill(store, { scope: 'project', name: 'pdf' }),
      renameStudioSkill(store, { scope: 'project', fromName: 'pdf', toName: 'pdf-forms' }),
      renameStudioSkillFile(store, {
        scope: 'project',
        name: 'pdf',
        from: 'references/a.md',
        to: 'references/b.md',
      }),
      deleteStudioSkillFile(store, { scope: 'project', name: 'pdf', path: 'references/a.md' }),
      putStudioSkill(store, {
        scope: 'project',
        name: 'pdf',
        body: '# Edited\n',
        frontmatter: { name: 'pdf', description: 'PDF.' },
      }),
    ].map((write) => write.catch((caught: unknown) => caught)),
  );
  for (const refusal of refusals)
    expect((refusal as BrainOperationError).problem).toMatchObject({
      status: 503,
      type: 'urn:openknowledge:error:concurrent-operation',
    });
  expect(steps).toEqual([]);
  expect(placements).toEqual([]);
});

test('an install whose removal finds the queue full after the new copy landed reports the copy', async () => {
  const { store, steps, placements } = documentRig(undefined, 'full');
  store.catalog.readServedSkill = async () => ({
    skill: (await store.catalog.listServedSkills())[0] as ServedSkill,
    files: [{ path: '.agents/skills/pdf/SKILL.md', text: '---\nname: pdf\n---\n' }],
  });
  const error = await installStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    targets: ['agents', 'codex'],
  }).catch((caught: unknown) => caught);
  expect((error as BrainOperationError).problem).toMatchObject({
    status: 500,
    options: {
      detail: 'Too many writes are queued on this brain. Retry shortly.',
      extensions: {
        committed: true,
        deleted: [],
        kept: ['.claude/skills/pdf', '.cursor/skills/pdf'],
        added: ['.codex/skills/pdf'],
      },
    },
  });
  expect(steps).toEqual(['exec (skill-install: pdf)']);
  expect(placements).toEqual(['record pdf .codex/skills/pdf']);
});

test('an edit of a SKILL.md whose frontmatter cannot be read rewrites the whole file once', async () => {
  const { store, steps } = documentRig(undefined, 'open', new Set(['.agents/skills/pdf/SKILL.md']));
  await putStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    body: '# Edited\n',
    frontmatter: { name: 'pdf', description: 'PDF.' },
  });
  expect(steps).toEqual([
    `markdown .agents/skills/pdf/SKILL.md ${JSON.stringify('---\nname: pdf\ndescription: PDF.\n---\n# Edited\n')}`,
  ]);
});

test('an edit that omits body patches the frontmatter and keeps the current body', async () => {
  const { store, steps } = documentRig(undefined, 'open');
  await patchStudioSkill(store, {
    name: 'pdf',
    frontmatter: { name: 'pdf', description: 'Sharper.' },
  });
  expect(steps).toEqual([
    'patch .agents/skills/pdf/SKILL.md {"name":"pdf","description":"Sharper."}',
  ]);
});

test('an edit that omits body on a SKILL.md whose frontmatter cannot be read is refused', async () => {
  const { store, steps } = documentRig(undefined, 'open', new Set(['.agents/skills/pdf/SKILL.md']));
  const error = await patchStudioSkill(store, {
    name: 'pdf',
    frontmatter: { name: 'pdf', description: 'PDF.' },
  }).catch((caught: unknown) => caught);
  expect((error as BrainOperationError).problem).toMatchObject({
    status: 400,
    type: 'urn:openknowledge:error:frontmatter-malformed',
    title: expect.stringMatching(/frontmatter.*brains_skills_replace/),
  });
  expect(steps).toEqual(['patch .agents/skills/pdf/SKILL.md {"name":"pdf","description":"PDF."}']);
});

test.each(['../escape.md', '/etc/escape.md', 'references/../../escape.md'])(
  'a skills.sh bundle with the path %s is refused and writes nothing',
  async (path) => {
    const ran: string[] = [];
    const registry = (async () =>
      new Response(
        JSON.stringify({
          files: [
            { path: 'SKILL.md', contents: '---\nname: pdf\ndescription: Pdf.\n---\n' },
            { path, contents: 'owned\n' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    const store: StudioSkillStore = {
      catalog: {
        listServedSkills: async () => [],
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
      paths: () => [],
      documentPaths: () => [],
      readStoredHead: unexpected('stored head read'),
      run: async (command) => {
        ran.push(command);
        return { kind: 'ran', run: { exitCode: 0, stdout: '', stderr: '' } } as ExecCallOutcome;
      },
      documents: noDocuments,
      exclusive: direct,
    };

    await expect(
      importStudioSkill(store, publicSkillFetchTransports(registry), {
        scope: 'project',
        source: 'acme/tools',
        skill: 'pdf',
      }),
    ).rejects.toMatchObject({
      problem: { status: 400, title: 'Invalid skill file path.' },
    });
    expect(ran).toEqual([]);
  },
);

test('an edit with a body is one write that keeps the other frontmatter keys and carries the summary', async () => {
  const { store, steps } = documentRig();
  const current = '---\nname: pdf\ndescription: PDF.\nlicense: MIT\n---\n# Old\n';
  const summaries: string[] = [];
  await patchStudioSkill(
    {
      ...store,
      readStoredHead: async () => ({ ok: true, content: current }),
      documents: {
        ...store.documents,
        replaceMarkdown: async (path, markdown, summary) => {
          summaries.push(summary);
          await store.documents.replaceMarkdown(path, markdown, summary);
        },
      },
    },
    {
      name: 'pdf',
      body: '# New\n',
      frontmatter: { description: 'Sharper.', 'allowed-tools': 'Read' },
      summary: 'Tighten the PDF skill',
    },
  );
  expect(steps).toEqual([
    `markdown .agents/skills/pdf/SKILL.md ${JSON.stringify('---\nname: pdf\ndescription: Sharper.\nlicense: MIT\nallowed-tools: Read\n---\n# New\n')}`,
  ]);
  expect(summaries).toEqual(['Tighten the PDF skill']);
});

test('a new skill named with a host is created in that host folder', async () => {
  const commands: { command: string; summary: string }[] = [];
  const store: StudioSkillStore = {
    catalog: {
      listServedSkills: async () => [],
      listServedSkillsWithRevision: async () => ({ skills: [], revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
    paths: () => [],
    documentPaths: () => [],
    readStoredHead: async () => ({ ok: false }) as never,
    run: async (command, summary) => {
      commands.push({ command, summary });
      return { kind: 'ran', run: { exitCode: 0 } } as ExecCallOutcome;
    },
    documents: noDocuments,
    exclusive: direct,
  };
  const result = await putStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    host: 'claude',
    body: '# PDF\n',
    frontmatter: { name: 'pdf', description: 'PDF.' },
  });
  expect(result).toMatchObject({ path: '.claude/skills/pdf/SKILL.md', created: true });
  expect(commands).toHaveLength(1);
  expect(commands[0]?.summary).toBe('skill-create: .claude/skills/pdf/SKILL.md');
});

test('renaming a missing skill onto an existing one is not found and writes nothing', async () => {
  const { store, steps } = documentRig();
  const existing: ServedSkill = {
    name: 'pdf-forms',
    path: '.agents/skills/pdf-forms',
    copies: ['.agents/skills/pdf-forms'],
    servable: true,
    description: 'PDF.',
    frontmatter: { name: 'pdf-forms', description: 'PDF.' },
    files: [],
  };
  const withExisting = {
    ...store,
    catalog: {
      ...store.catalog,
      listServedSkills: async (filter?: { readonly name: string }) =>
        filter?.name === 'pdf-forms' ? [existing] : [],
    },
  };
  await expect(
    renameStudioSkill(withExisting, {
      scope: 'project',
      fromName: 'missing',
      toName: 'pdf-forms',
      body: '# Replacement\n',
      frontmatter: { name: 'pdf-forms', description: 'Replacement.' },
    }),
  ).rejects.toMatchObject({
    problem: { status: 404, type: 'urn:openknowledge:error:not-found' },
  });
  expect(steps).toEqual([]);
});

test('a rename carries the caller summary', async () => {
  const { store, steps } = documentRig();
  await renameStudioSkill(store, {
    scope: 'project',
    fromName: 'pdf',
    toName: 'pdf-forms',
    summary: 'Name it for forms',
  });
  expect(steps[0]).toBe(
    'rename .agents/skills/pdf -> .agents/skills/pdf-forms (Name it for forms)',
  );
});

test('import stores a script as a document without running it, and binary companions as bytes outside the shell command', async () => {
  const fs = new InMemoryFs();
  const bash = new Bash({ fs, cwd: '/' });
  const commands: string[] = [];
  const companions: { path: string; bytes: Uint8Array }[] = [];
  const script = 'printf should-never-execute > /executed\n';
  const binary = '\u0000\u0001\u0002';
  const registry = (async () =>
    Response.json({
      files: [
        { path: 'SKILL.md', contents: '---\nname: pdf\ndescription: PDF.\n---\n' },
        { path: 'scripts/run.sh', contents: script },
        { path: 'assets/raw.bin', contents: binary },
      ],
    })) as typeof fetch;
  const store: StudioSkillStore = {
    catalog: {
      listServedSkills: async () => [],
      listServedSkillsWithRevision: async () => ({ skills: [], revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
    paths: () => [],
    documentPaths: () => [],
    readStoredHead: unexpected('head'),
    documents: noDocuments,
    exclusive: direct,
    run: async (command) => {
      commands.push(command);
      return { kind: 'ran', run: await bash.exec(command) } as ExecCallOutcome;
    },
    writeSkillAsset: async (path, bytes) => {
      const folder = path.split('/').slice(0, 3).join('/');
      expect(await fs.exists(`/${folder}/SKILL.md`)).toBe(true);
      await fs.writeFile(`/${path}`, bytes);
      companions.push({ path: path.replace(folder, '.agents/skills/pdf'), bytes });
    },
  };
  expect(
    (
      await importStudioSkill(store, publicSkillFetchTransports(registry), {
        scope: 'project',
        source: 'acme/tools',
        skill: 'pdf',
      })
    ).created,
  ).toBe(true);
  expect(companions).toEqual([
    { path: '.agents/skills/pdf/assets/raw.bin', bytes: new TextEncoder().encode(binary) },
  ]);
  expect(await fs.readFile('/.agents/skills/pdf/scripts/run.sh')).toBe(script);
  expect(await fs.exists('/executed')).toBe(false);
  commands.length = 0;
  const { writeSkillAsset: _write, ...withoutAssets } = store;
  await expect(
    importStudioSkill(withoutAssets, publicSkillFetchTransports(registry), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'pdf',
    }),
  ).rejects.toMatchObject({
    problem: { status: 501, type: 'urn:openknowledge:error:not-implemented' },
  });
  expect(commands).toEqual([]);
});

test('an import with stored companions names the nonempty pages it staged on the command that publishes them', async () => {
  const fs = new InMemoryFs();
  const bash = new Bash({ fs, cwd: '/' });
  const runs: { readonly step: string; readonly publishedPages: unknown }[] = [];
  const registry = (async () =>
    Response.json({
      files: [
        { path: 'SKILL.md', contents: '---\nname: pdf\ndescription: PDF.\n---\n# PDF\n' },
        { path: 'refs/guide.md', contents: '# Guide\n' },
        { path: 'refs/empty.md', contents: '' },
        { path: 'assets/raw.bin', contents: '\u0000\u0001\u0002' },
      ],
    })) as typeof fetch;
  const store: StudioSkillStore = {
    catalog: {
      listServedSkills: async () => [],
      listServedSkillsWithRevision: async () => ({ skills: [], revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
    paths: () => [],
    documentPaths: () =>
      fs
        .getAllPaths()
        .filter((path) => path.endsWith('.md'))
        .map((path) => storedDocumentPath(path.slice(1))),
    readStoredHead: unexpected('head'),
    documents: noDocuments,
    exclusive: direct,
    run: async (command, _summary, preconditions) => {
      runs.push({
        step: command.includes('mv ') ? 'publish' : 'stage',
        publishedPages: preconditions?.publishedPages,
      });
      return { kind: 'ran', run: await bash.exec(command) } as ExecCallOutcome;
    },
    writeSkillAsset: async (path, bytes) => {
      await fs.writeFile(`/${path}`, bytes);
    },
  };

  await importStudioSkill(store, publicSkillFetchTransports(registry), {
    scope: 'project',
    source: 'acme/tools',
    skill: 'pdf',
  });

  expect(runs).toEqual([
    { step: 'stage', publishedPages: undefined },
    {
      step: 'publish',
      publishedPages: ['.agents/skills/pdf/SKILL.md', '.agents/skills/pdf/refs/guide.md'],
    },
  ]);
});

test('install copies companion bytes without decoding them as text', async () => {
  const fs = new InMemoryFs();
  const bash = new Bash({ fs, cwd: '/' });
  const source: ServedSkill = {
    name: 'pdf',
    path: '.agents/skills/pdf',
    copies: ['.agents/skills/pdf'],
    servable: true,
    description: 'PDF.',
    frontmatter: {},
    files: [],
  };
  const bytes = new Uint8Array([0, 255, 128, 10]);
  await fs.mkdir('/.agents/skills/pdf/assets', { recursive: true });
  await fs.writeFile('/.agents/skills/pdf/assets/raw.bin', bytes);
  const bundle: ServedSkillBundle = {
    skill: source,
    files: [
      {
        path: storedDocumentPath('.agents/skills/pdf/SKILL.md'),
        text: '---\nname: pdf\ndescription: PDF.\n---\n',
      },
    ],
    assets: [{ path: '.agents/skills/pdf/assets/raw.bin', size: 4, digest: 'raw', kind: 'asset' }],
  };
  const store: StudioSkillStore = {
    catalog: {
      listServedSkills: async () => [source],
      listServedSkillsWithRevision: async () => ({ skills: [source], revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async () => bundle,
      readServedSkillFile: async () => undefined,
    },
    paths: () => [],
    documentPaths: () => [],
    readStoredHead: unexpected('head'),
    documents: noDocuments,
    exclusive: direct,
    run: async (command) => ({ kind: 'ran', run: await bash.exec(command) }) as ExecCallOutcome,
  };
  await installStudioSkill(store, { scope: 'project', name: 'pdf', add: ['cursor'] });
  expect(await fs.readFileBuffer('/.cursor/skills/pdf/assets/raw.bin')).toEqual(bytes);
});

test.each([
  'inkeep/open-knowledge-skills',
  'inkeep/openknowledge-plugins',
  'inkeep/open-knowledge-plugins',
])(
  'a Cloud brain adds open-knowledge-write-skill only when it fetches it from %s',
  async (repo) => {
    const { store, steps } = documentRig();
    const writeSkill = 'open-knowledge-write-skill';
    const manifest = `---\nname: ${writeSkill}\ndescription: Helps.\n---\n`;
    const registry = (async () =>
      Response.json({ files: [{ path: 'SKILL.md', contents: manifest }] })) as typeof fetch;
    const imported = (request: BrainSkillImportRequest) =>
      importStudioSkill(store, publicSkillFetchTransports(registry), request).then(
        (success) => success.name,
        (error: { problem?: { status: number; title: string } }) => [
          error.problem?.status,
          error.problem?.title,
        ],
      );
    const reserved = [400, `${writeSkill} is reserved for OpenKnowledge's own skills.`];

    expect({
      notes: await imported({
        scope: 'project',
        source: 'inkeep/open-knowledge-skills',
        skill: 'open-knowledge-notes',
        files: [{ path: 'SKILL.md', text: manifest }],
      }),
      inline: await imported({
        scope: 'project',
        source: repo,
        skill: writeSkill,
        files: [{ path: 'SKILL.md', text: manifest }],
      }),
      otherRepo: await imported({ scope: 'project', source: 'acme/tools', skill: writeSkill }),
    }).toEqual({
      notes: [400, "open-knowledge-notes is reserved for OpenKnowledge's own skills."],
      inline: reserved,
      otherRepo: reserved,
    });
    expect(steps).toEqual([]);
    expect(await imported({ scope: 'project', source: repo, skill: writeSkill })).toBe(writeSkill);
  },
);

test('inline import verifies companion digests before committing any document', async () => {
  const { store, steps } = documentRig();
  const writes: Uint8Array[] = [];
  const binary = await encodeSkillCompanion('scripts/raw.bin', new Uint8Array([0, 255, 128]));
  const request = {
    scope: 'project' as const,
    source: 'global:notes',
    skill: 'notes',
    files: [{ path: 'SKILL.md', text: '---\nname: notes\ndescription: Notes.\n---\n' }],
    companions: [binary],
  };
  const writable = {
    ...store,
    writeSkillAsset: async (_path: string, bytes: Uint8Array) => {
      writes.push(bytes);
    },
  };
  await expect(
    importStudioSkill(writable, publicSkillFetchTransports(fetch), {
      ...request,
      companions: [{ ...binary, sha256: '0'.repeat(64) }],
    }),
  ).rejects.toMatchObject({ problem: { status: 400, title: 'Skill companion digest mismatch.' } });
  expect(steps).toEqual([]);
  expect(writes).toEqual([]);
});

test.each(['put', 'rename', 'delete'] as const)(
  'asset companion %s uses byte storage rather than document mutations',
  async (action) => {
    const fs = new InMemoryFs();
    const bash = new Bash({ fs, cwd: '/' });
    const path = '.agents/skills/pdf/assets/raw.bin';
    const bytes = new Uint8Array([0, 255, 128]);
    await fs.mkdir('/.agents/skills/pdf/assets', { recursive: true });
    await fs.writeFile(`/${path}`, bytes);
    const source: ServedSkill = {
      name: 'pdf',
      path: '.agents/skills/pdf',
      copies: ['.agents/skills/pdf'],
      servable: true,
      description: 'PDF.',
      frontmatter: {},
      files: [{ path, size: 3, digest: 'bytes', kind: 'asset' }],
    };
    const store: StudioSkillStore = {
      catalog: {
        listServedSkills: async () => [source],
        listServedSkillsWithRevision: async () => ({ skills: [source], revision: undefined }),
        revision: async () => undefined,
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
      paths: () => [path],
      documentPaths: () => [],
      readStoredHead: unexpected('head'),
      documents: noDocuments,
      exclusive: direct,
      run: async (command) => ({ kind: 'ran', run: await bash.exec(command) }) as ExecCallOutcome,
      writeSkillAsset: (target, content) => fs.writeFile(`/${target}`, content),
    };
    if (action === 'put') {
      await putStudioSkillFile(store, {
        scope: 'project',
        name: 'pdf',
        path: 'assets/raw.bin',
        content: 'inert text',
      });
      expect(await fs.readFileBuffer(`/${path}`)).toEqual(new TextEncoder().encode('inert text'));
    } else if (action === 'rename') {
      await renameStudioSkillFile(store, {
        scope: 'project',
        name: 'pdf',
        from: 'assets/raw.bin',
        to: 'scripts/moved.bin',
      });
      expect(await fs.readFileBuffer('/.agents/skills/pdf/scripts/moved.bin')).toEqual(bytes);
      expect(await fs.exists(`/${path}`)).toBe(false);
    } else {
      expect(
        await deleteStudioSkillFile(store, {
          scope: 'project',
          name: 'pdf',
          path: 'assets/raw.bin',
        }),
      ).toMatchObject({ existed: true });
      expect(await fs.exists(`/${path}`)).toBe(false);
    }
  },
);

describe('a save to a stored companion', () => {
  async function storedCompanionRig(held: string) {
    const path = '.agents/skills/pdf/assets/raw.bin';
    const written: Uint8Array[] = [];
    const source: ServedSkill = {
      name: 'pdf',
      path: '.agents/skills/pdf',
      copies: ['.agents/skills/pdf'],
      servable: true,
      description: 'PDF.',
      frontmatter: {},
      files: [{ path, size: held.length, digest: await skillFileDigest(held), kind: 'asset' }],
    };
    const store: StudioSkillStore = {
      catalog: {
        listServedSkills: async () => [source],
        listServedSkillsWithRevision: async () => ({ skills: [source], revision: undefined }),
        revision: async () => undefined,
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
      paths: () => [path],
      documentPaths: () => [],
      readStoredHead: unexpected('head'),
      documents: noDocuments,
      exclusive: direct,
      run: unexpected('run'),
      writeSkillAsset: async (_path, bytes) => {
        written.push(bytes);
      },
    };
    return { store, written };
  }

  const request = {
    scope: 'project' as const,
    name: 'pdf',
    path: 'assets/raw.bin',
    content: 'new text',
  };

  test('saves when base is the text of the bytes it holds', async () => {
    const { store, written } = await storedCompanionRig('held text');

    await putStudioSkillFile(store, { ...request, base: 'held text' });

    expect(written).toEqual([new TextEncoder().encode('new text')]);
  });

  test('refuses a base that does not match and writes nothing', async () => {
    const { store, written } = await storedCompanionRig('held text');

    await expect(putStudioSkillFile(store, { ...request, base: '' })).rejects.toMatchObject({
      problem: { status: 409, type: 'urn:openknowledge:error:concurrent-operation' },
    });
    expect(written).toEqual([]);
  });
});

test.each([false, true])(
  'companion replacement keeps the original until staged uploads finish (upload fails: %s)',
  async (failUpload) => {
    const fs = new InMemoryFs();
    const bash = new Bash({ fs, cwd: '/' });
    const folder = '.agents/skills/pdf';
    const oldManifest = '---\nname: pdf\ndescription: Old PDF.\n---\n';
    const oldBytes = new Uint8Array([0, 255, 1]);
    const newBytes = new Uint8Array([0, 128, 2]);
    await fs.mkdir(`/${folder}/assets`, { recursive: true });
    await fs.writeFile(`/${folder}/SKILL.md`, oldManifest);
    await fs.writeFile(`/${folder}/assets/raw.bin`, oldBytes);
    const source: ServedSkill = {
      name: 'pdf',
      path: folder,
      copies: [folder],
      servable: true,
      description: 'Old PDF.',
      frontmatter: {},
      files: [{ path: `${folder}/assets/raw.bin`, size: 3, digest: 'old', kind: 'asset' }],
    };
    const store: StudioSkillStore = {
      catalog: {
        listServedSkills: async () => [source],
        listServedSkillsWithRevision: async () => ({ skills: [source], revision: undefined }),
        revision: async () => undefined,
        readServedSkill: async () => ({
          skill: source,
          files: [{ path: storedDocumentPath(`${folder}/SKILL.md`), text: oldManifest }],
        }),
        readServedSkillFile: async () => undefined,
      },
      paths: () => [`${folder}/SKILL.md`, `${folder}/assets/raw.bin`],
      documentPaths: () => [storedDocumentPath(`${folder}/SKILL.md`)],
      readStoredHead: unexpected('head'),
      documents: noDocuments,
      exclusive: direct,
      run: async (command) => ({ kind: 'ran', run: await bash.exec(command) }) as ExecCallOutcome,
      writeSkillAsset: async (path, bytes) => {
        expect(await fs.readFile(`/${folder}/SKILL.md`)).toBe(oldManifest);
        expect(await fs.readFileBuffer(`/${folder}/assets/raw.bin`)).toEqual(oldBytes);
        if (failUpload) throw new Error('upload failed');
        await fs.writeFile(`/${path}`, bytes);
      },
    };
    const nextManifest = '---\nname: pdf\ndescription: New PDF.\n---\n';
    const request = {
      scope: 'project' as const,
      source: 'global:pdf',
      skill: 'pdf',
      replace: true,
      files: [{ path: 'SKILL.md', text: nextManifest }],
      companions: [await encodeSkillCompanion('assets/raw.bin', newBytes)],
    };
    if (failUpload)
      await expect(
        importStudioSkill(store, publicSkillFetchTransports(fetch), request),
      ).rejects.toThrow('upload failed');
    else await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
    expect(await fs.readFile(`/${folder}/SKILL.md`)).toBe(failUpload ? oldManifest : nextManifest);
    expect(await fs.readFileBuffer(`/${folder}/assets/raw.bin`)).toEqual(
      failUpload ? oldBytes : newBytes,
    );
    expect(await fs.readdir('/.agents/skills')).toEqual(['pdf']);
  },
);

function recordSkillLogs() {
  const logged: { level: string; data: Record<string, unknown> }[] = [];
  const record = (level: string) => (data: unknown) => {
    logged.push({ level, data: data as Record<string, unknown> });
  };
  const previous = setRuntimeLoggerFactory((name) => ({
    error: name === 'skills' ? record('error') : () => {},
    warn: name === 'skills' ? record('warn') : () => {},
    info: () => {},
    debug: () => {},
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  return (event: string) =>
    logged
      .filter(({ data }) => data.event === event)
      .map(({ level, data: { err: _err, ...data } }) => ({ level, ...data }));
}

async function folderHostImport(
  settles: boolean[],
  existing = true,
  options: {
    readonly listedAfter?: number;
    readonly failRemoval?: boolean;
    readonly afterMove?: 'unlisted' | 'unreadable';
    readonly throughLink?: boolean;
  } = {},
) {
  const fs = new InMemoryFs();
  const bash = new Bash({ fs, cwd: '/' });
  const folder = '.agents/skills/pdf';
  const oldManifest = '---\nname: pdf\ndescription: Old PDF.\n---\n';
  const oldBytes = new Uint8Array([0, 255, 1]);
  const newBytes = new Uint8Array([0, 128, 2]);
  await fs.mkdir(existing ? `/${folder}/assets` : '/.agents/skills', { recursive: true });
  if (existing) {
    await fs.writeFile(`/${folder}/SKILL.md`, oldManifest);
    await fs.writeFile(`/${folder}/assets/raw.bin`, oldBytes);
  }
  const link = '.claude/skills/pdf';
  if (options.throughLink) {
    await fs.mkdir('/.claude/skills', { recursive: true });
    await fs.symlink('../../.agents/skills/pdf', `/${link}`);
  }
  const source: ServedSkill = {
    name: 'pdf',
    path: folder,
    copies: [folder],
    servable: true,
    description: 'Old PDF.',
    frontmatter: {},
    files: [{ path: `${folder}/assets/raw.bin`, size: 3, digest: 'old', kind: 'asset' }],
  };
  let paths: string[] = [];
  const settled: string[][] = [];
  const refresh = async () => {
    paths = (await bash.exec('find /.agents/skills -type f')).stdout
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => line.slice(1));
  };
  await refresh();
  const store: StudioSkillStore = {
    catalog: {
      listServedSkills: async () => (existing ? [source] : []),
      listServedSkillsWithRevision: async () => ({
        skills: existing ? [source] : [],
        revision: undefined,
      }),
      revision: async () => undefined,
      readServedSkill: async () => {
        const moved = settled.length >= (existing ? 2 : 1);
        if (moved && options.afterMove === 'unreadable') throw new Error('catalog read failed');
        const listed = existing
          ? !(moved && options.afterMove === 'unlisted')
          : settled.length >= (options.listedAfter ?? 1);
        return listed
          ? {
              skill: source,
              files: [{ path: storedDocumentPath(`${folder}/SKILL.md`), text: oldManifest }],
            }
          : undefined;
      },
      readServedSkillFile: async () => undefined,
    },
    paths: () => paths,
    documentPaths: () => paths.filter((path) => path.endsWith('.md')).map(storedDocumentPath),
    readStoredHead: async (name) => ({
      ok: true,
      content: await fs.readFile(`/${name}`),
      version: { epoch: 'e', seq: 1 },
    }),
    documents: noDocuments,
    exclusive: direct,
    run: async (command) => {
      if (options.failRemoval && command.startsWith('rm -rf') && command.includes('ok-replaced-'))
        throw new Error('rm refused');
      const run = await bash.exec(command);
      await refresh();
      return { kind: 'ran', run } as ExecCallOutcome;
    },
    writeSkillAsset: async (path, bytes) => {
      await fs.writeFile(`/${path}`, bytes);
      await refresh();
    },
    settleProjection: async () => {
      settled.push([...paths]);
      return (settles.length > 1 ? settles.shift() : settles[0]) ?? false;
    },
    ...(options.throughLink
      ? {
          links: {
            create: unexpected('link create'),
            remove: unexpected('link remove'),
            list: () => [{ path: link, target: '../../.agents/skills/pdf' }],
            real: (path: string) => (path === link ? folder : undefined),
            rename: unexpected('link rename'),
            repoint: unexpected('link repoint'),
          },
        }
      : {}),
  };
  const request = {
    scope: 'project' as const,
    source: 'global:pdf',
    skill: 'pdf',
    ...(options.throughLink ? { path: '.claude/skills' } : {}),
    replace: existing,
    files: [{ path: 'SKILL.md', text: '---\nname: pdf\ndescription: New PDF.\n---\n' }],
    companions: [await encodeSkillCompanion('assets/raw.bin', newBytes)],
  };
  const outcome = await importStudioSkill(store, publicSkillFetchTransports(fetch), request).then(
    () => 'imported',
    (error: unknown) => {
      const problem = (error instanceof CommittedChangeError ? error.cause : error) as {
        problem?: {
          status?: number;
          title?: string;
          options?: { extensions?: Record<string, unknown> };
        };
      };
      return {
        status: problem.problem?.status,
        title: problem.problem?.title ?? '',
        committed: problem.problem?.options?.extensions?.committed,
      };
    },
  );
  return {
    outcome,
    newSkill: (await fs.readFile(`/${folder}/SKILL.md`)).includes('New PDF.'),
    bytes: await fs.readFileBuffer(`/${folder}/assets/raw.bin`),
    skills: (await fs.readdir('/.agents/skills')).map((name) =>
      name.startsWith('ok-replaced-') ? 'ok-replaced-*' : name,
    ),
    lastSettleSaw: settled.at(-1) ?? [],
    settleCount: settled.length,
    link: options.throughLink
      ? {
          symbolic: (await fs.lstat(`/${link}`)).isSymbolicLink,
          target: await fs.readlink(`/${link}`),
        }
      : undefined,
    oldBytes,
    newBytes,
  };
}

test('a new folder-host import whose companion is not listed after its settle still answers and logs it', async () => {
  const events = recordSkillLogs();
  const result = await folderHostImport([true], false, { listedAfter: 2 });

  expect({
    result,
    logged: events('skill-import.unconfirmed'),
  }).toMatchObject({
    result: { outcome: 'imported', newSkill: true, settleCount: 1 },
    logged: [{ level: 'warn', dest: '.agents/skills/pdf', listing: 'unlisted' }],
  });
});

test('a new folder-host import whose listing cannot be read still answers', async () => {
  const result = await folderHostImport([true], false, { afterMove: 'unreadable' });

  expect(result).toMatchObject({ outcome: 'imported', newSkill: true, skills: ['pdf'] });
});

test('a folder-host replacement whose folder settles lands the new skill and keeps no aside folder', async () => {
  const result = await folderHostImport([true, true]);

  expect(result).toMatchObject({
    outcome: 'imported',
    newSkill: true,
    bytes: result.newBytes,
    skills: ['pdf'],
  });
});

test('a folder-host replacement addressed at a per-skill link swaps the real skill and leaves the link a link', async () => {
  const result = await folderHostImport([true, true], true, { throughLink: true });

  expect(result).toMatchObject({
    outcome: 'imported',
    newSkill: true,
    bytes: result.newBytes,
    skills: ['pdf'],
    link: { symbolic: true, target: '../../.agents/skills/pdf' },
  });
});

test('a folder-host replacement whose folder never settles puts the original back and answers 503', async () => {
  const result = await folderHostImport([false]);

  expect(result).toMatchObject({
    outcome: { status: 503 },
    newSkill: false,
    bytes: result.oldBytes,
    skills: ['pdf'],
  });
});

test('a folder-host replacement whose folder does not confirm the new files keeps the previous copy and says where', async () => {
  const result = await folderHostImport([true, false]);

  expect(result).toMatchObject({
    outcome: {
      status: 500,
      committed: true,
      title: expect.stringMatching(
        /^The new \.agents\/skills\/pdf is in place, but the brain folder has not confirmed its files yet\. The previous copy is kept at \.agents\/skills\/ok-replaced-/,
      ),
    },
    newSkill: true,
    bytes: result.newBytes,
    skills: ['ok-replaced-*', 'pdf'],
  });
});

test.each(['unlisted', 'unreadable'] as const)(
  'a folder-host replacement whose new files are %s after the move keeps the previous copy and says where',
  async (afterMove) => {
    const result = await folderHostImport([true, true], true, { afterMove });

    expect(result).toMatchObject({
      outcome: {
        status: 500,
        committed: true,
        title: expect.stringMatching(
          /^The new \.agents\/skills\/pdf is in place, but the brain folder has not confirmed its files yet\. The previous copy is kept at \.agents\/skills\/ok-replaced-/,
        ),
      },
      newSkill: true,
      bytes: result.newBytes,
      skills: ['ok-replaced-*', 'pdf'],
    });
  },
);

test('a folder-host replacement that cannot remove the previous copy says the new skill is in place and where the copy is', async () => {
  const events = recordSkillLogs();
  const result = await folderHostImport([true, true], true, { failRemoval: true });

  expect(events('skill-import.stopped')).toEqual([
    {
      level: 'error',
      event: 'skill-import.stopped',
      previousPath: expect.stringMatching(/^\.agents\/skills\/ok-replaced-/),
      path: '.agents/skills/pdf/SKILL.md',
    },
  ]);

  expect(result).toMatchObject({
    outcome: {
      status: 500,
      committed: true,
      title: expect.stringMatching(
        /^The new \.agents\/skills\/pdf is in place, but the previous copy could not be removed and is left at \.agents\/skills\/ok-replaced-/,
      ),
    },
    newSkill: true,
    bytes: result.newBytes,
    skills: ['ok-replaced-*', 'pdf'],
  });
});

test('inline import schemas reject companions without a files bundle', () => {
  for (const schema of [SkillInlineImportRequestSchema, BrainSkillImportRequestSchema]) {
    expect(
      schema.safeParse({ scope: 'project', source: 'acme/pdf', skill: 'pdf', companions: [] })
        .success,
    ).toBe(false);
    expect(schema.safeParse({ scope: 'project', source: 'acme/pdf', skill: 'pdf' }).success).toBe(
      true,
    );
  }
});

const PDF_SKILL_MD = '---\nname: pdf\ndescription: PDF.\n---\n\n# PDF\n';

function localHost(
  configured: readonly EditorId[] = [],
  disk: Readonly<Record<string, string>> = {},
): LocalSkillHost {
  return {
    installableEditors: () => ['claude', 'codex'],
    hubOffered: () => false,
    configuredTargets: () => configured,
    installedSkills: () => ({ skills: [], packs: [] }),
    diskSkillMd: (folder) => disk[folder],
  };
}

function folderHostRig(
  options: {
    readonly skillMd?: string;
    readonly configured?: readonly EditorId[];
    readonly scripts?: boolean;
    readonly disk?: Readonly<Record<string, string>>;
    readonly storedPaths?: readonly string[];
  } = {},
) {
  const rig = documentRig();
  const skillMd = options.skillMd ?? PDF_SKILL_MD;
  const skill: ServedSkill = {
    ...rig.skill,
    files: [
      ...rig.skill.files,
      ...(options.scripts === true
        ? [{ path: '.agents/skills/pdf/scripts/run.sh', size: 1, digest: 'sha256:y' }]
        : []),
    ],
  };
  const store: StudioSkillStore = {
    ...rig.store,
    readStoredHead: unexpected('stored head read'),
    documentPaths: () => [],
    ...(options.storedPaths === undefined ? {} : { paths: () => [...(options.storedPaths ?? [])] }),
    catalog: {
      ...rig.store.catalog,
      listServedSkills: async (filter?: { readonly name: string }) =>
        filter === undefined || filter.name === skill.name ? [skill] : [],
      readServedSkill: async () => ({
        skill,
        files: [{ path: storedDocumentPath('.agents/skills/pdf/SKILL.md'), text: skillMd }],
      }),
      readServedSkillFile: async (path: string) =>
        path === '.agents/skills/pdf/SKILL.md' ? { text: skillMd, skill } : undefined,
    },
    local: localHost(options.configured, options.disk),
  };
  return { ...rig, store };
}

test('on a folder host a write to a built-in skill is refused with the Node server title', async () => {
  const { store, steps } = folderHostRig();

  await expect(
    putStudioSkill(store, {
      scope: 'project',
      name: 'openknowledge',
      body: 'hijacked',
      frontmatter: { name: 'openknowledge', description: 'hijacked' },
    }),
  ).rejects.toMatchObject({
    problem: {
      status: 400,
      type: 'urn:openknowledge:error:reserved-document-name',
      title: reservedBuiltinSkillTitle('openknowledge'),
    },
  });
  expect(steps).toEqual([]);
});

test('on a folder host an install leaves a different same-name skill on disk alone and warns', async () => {
  const { store, steps, placements } = folderHostRig({
    disk: { '.codex/skills/pdf': '---\nname: pdf\ndescription: Another PDF.\n---\n' },
  });

  const installed = await installStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    add: ['codex'],
  });

  expect(installed.hosts).toEqual(['agents', 'claude', 'cursor']);
  expect(installed.warningCodes).toEqual(['name_conflict']);
  expect(installed.warnings[0]).toContain('codex');
  expect(steps).toEqual([]);
  expect(placements).toEqual([]);
});

test('on a folder host an install skips an editor folder the store holds another skill in', async () => {
  const { store, steps } = folderHostRig({ storedPaths: ['.codex/skills/pdf/SKILL.md'] });

  const installed = await installStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    add: ['codex'],
  });

  expect(installed.warningCodes).toEqual(['name_conflict']);
  expect(installed.hosts).not.toContain('codex');
  expect(steps).toEqual([]);
});

test('on a folder host installing a built-in the project lacks answers not found', async () => {
  const { store } = folderHostRig();

  await expect(
    installStudioSkill(store, { scope: 'project', name: 'open-knowledge-discovery' }),
  ).rejects.toMatchObject({ problem: { status: 404 } });
});

test('on a folder host installing a skill the store refused for conflict markers names the conflict', async () => {
  const { store } = folderHostRig({
    disk: {
      '.openknowledge/skills/conflicted':
        '---\nname: conflicted\ndescription: d\n---\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n',
    },
  });

  await expect(
    installStudioSkill(store, { scope: 'project', name: 'conflicted', targets: ['claude'] }),
  ).rejects.toMatchObject({
    problem: { status: 400, title: expect.stringContaining('conflict markers') },
  });
});

test('on a folder host an install refuses a name with a path before reading any folder', async () => {
  const read: string[] = [];
  const { store } = folderHostRig({
    disk: {
      '.openknowledge/skills/../../outside':
        '---\nname: outside\ndescription: d\n---\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n',
    },
  });
  const local = store.local;
  if (local === undefined) throw new Error('folder host rig has no local host');
  const watched: StudioSkillStore = {
    ...store,
    local: {
      ...local,
      diskSkillMd: (folder) => {
        read.push(folder);
        return local.diskSkillMd(folder);
      },
    },
  };

  await expect(
    installStudioSkill(watched, { scope: 'project', name: '../../outside' }),
  ).rejects.toMatchObject({
    problem: { status: 400, title: 'Invalid skill name.' },
  });
  expect(read).toEqual([]);
});

test('on a folder host installing a valid skill the store does not serve yet answers not found', async () => {
  const { store } = folderHostRig({
    disk: { '.openknowledge/skills/later': '---\nname: later\ndescription: d\n---\n' },
  });

  await expect(
    installStudioSkill(store, { scope: 'project', name: 'later', targets: ['claude'] }),
  ).rejects.toMatchObject({ problem: { status: 404 } });
});

test('on a folder host a bare install copies into the editors the project configures', async () => {
  const { store, steps, placements } = folderHostRig({ configured: ['codex', 'claude'] });

  const installed = await installStudioSkill(store, { scope: 'project', name: 'pdf' });

  expect(installed.hosts).toEqual(['agents', 'claude', 'cursor', 'codex']);
  expect(installed.warningCodes).toEqual([]);
  expect(steps).toEqual(['exec (skill-install: pdf)']);
  expect(placements).toEqual(['record pdf .codex/skills/pdf']);
});

test('on a folder host a bare install with no configured editor warns and copies nothing', async () => {
  const { store, steps } = folderHostRig();

  const installed = await installStudioSkill(store, { scope: 'project', name: 'pdf' });

  expect(installed.warningCodes).toEqual(['no_targets']);
  expect(installed.warnings[0]).toContain('No editor is configured for this brain');
  expect(installed.hosts).toEqual(['agents', 'claude', 'cursor']);
  expect(steps).toEqual([]);
});

test('a bare install on a brain store copies nothing and warns about nothing', async () => {
  const { store, steps } = documentRig();

  const installed = await installStudioSkill(store, { scope: 'project', name: 'pdf' });

  expect(installed.warningCodes).toEqual([]);
  expect(steps).toEqual([]);
});

test('a folder-host install warns about scripts and a missing description', async () => {
  const { store } = folderHostRig({
    skillMd: '---\nname: pdf\ndescription: ""\n---\n\n# PDF\n',
    scripts: true,
  });

  const installed = await installStudioSkill(store, {
    scope: 'project',
    name: 'pdf',
    targets: ['claude'],
  });

  expect(installed.scripts).toBe(true);
  expect(installed.warningCodes).toEqual(['scripts_present', 'no_description']);
});

test('a folder-host install refuses a SKILL.md with conflict markers or a mismatched name', async () => {
  for (const skillMd of [
    '---\nname: pdf\ndescription: d\n---\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n',
    '---\nname: other\ndescription: d\n---\n# PDF\n',
  ]) {
    const { store, steps } = folderHostRig({ skillMd, configured: ['codex'] });
    await expect(
      installStudioSkill(store, { scope: 'project', name: 'pdf', targets: ['codex'] }),
    ).rejects.toMatchObject({
      problem: {
        status: 400,
        type: 'urn:openknowledge:error:invalid-request',
        title: expect.stringContaining('cannot be installed'),
      },
    });
    expect(steps).toEqual([]);
  }
});

test("a folder host refuses only Open Knowledge's own skill names, as reserved document names", async () => {
  const { store } = folderHostRig();

  await expect(
    putStudioSkill(store, {
      scope: 'project',
      name: 'openknowledge',
      body: 'x',
      frontmatter: { name: 'openknowledge', description: 'd' },
    }),
  ).rejects.toMatchObject({
    problem: { status: 400, type: 'urn:openknowledge:error:reserved-document-name' },
  });
  expect(
    await putStudioSkill(store, {
      scope: 'project',
      name: 'open-knowledge-mine',
      body: 'x',
      frontmatter: { name: 'open-knowledge-mine', description: 'd' },
    }),
  ).toMatchObject({ created: true });
});

test('on a folder host a rename names a markdown reference as a document, as on Node', async () => {
  const rig = documentRig();
  const store: StudioSkillStore = { ...rig.store, local: localHost() };

  expect(
    await renameStudioSkillFile(store, {
      scope: 'project',
      name: 'pdf',
      from: 'references/a.md',
      to: 'notes/b.txt',
    }),
  ).toEqual({
    from: 'references/a.md',
    to: 'notes/b.txt',
    fromDocumentPath: '.agents/skills/pdf/references/a.md',
  });
});

test('on a folder host only a markdown reference is written as a document, and Cloud answers as before', async () => {
  const rig = documentRig();
  const local: StudioSkillStore = { ...rig.store, local: localHost() };
  const put = (store: StudioSkillStore, path: string) =>
    putStudioSkillFile(store, { scope: 'project', name: 'pdf', path, content: '# B\n' });

  expect(await put(local, 'scripts/run.sh')).toMatchObject({ kind: 'script', content: false });
  expect(await put(local, 'references/b.mdx')).toMatchObject({
    kind: 'reference',
    content: false,
  });
  expect(await put(local, 'references/b.md')).toMatchObject({ kind: 'reference', content: true });
  expect(await put(rig.store, 'scripts/run.sh')).toMatchObject({ kind: 'script', content: true });
});

describe('saving a brain skill file against the text it was opened with', () => {
  const script = '.agents/skills/pdf/scripts/run.sh';
  const version: StoredHeadVersion = { epoch: 'e1', seq: 4 };

  function savingRig(current: string) {
    const rig = documentRig();
    const ran: { readonly command: string; readonly preconditions: unknown }[] = [];
    const store: StudioSkillStore = {
      ...rig.store,
      paths: () => [...rig.store.paths(), script],
      readStoredHead: async (name) =>
        name === script
          ? { ok: true, content: current, version }
          : { ok: false, reason: 'not-found' },
      run: async (command, _summary, preconditions) => {
        ran.push({ command, preconditions });
        return { kind: 'ran', run: { exitCode: 0 } } as ExecCallOutcome;
      },
    };
    return { store, ran };
  }

  test('a save whose base still matches writes only while the file stays at the version it read', async () => {
    const { store, ran } = savingRig('echo one\n');

    await putStudioSkillFile(store, {
      scope: 'project',
      name: 'pdf',
      path: 'scripts/run.sh',
      content: 'echo two\n',
      base: 'echo one\n',
    });

    expect(ran).toHaveLength(1);
    expect(ran[0]?.command).toContain('echo two');
    expect(ran[0]?.preconditions).toEqual({ expectedHeads: [{ name: script, version }] });
  });

  test('a head that moves between the read and the commit is the same refusal', async () => {
    const { store } = savingRig('echo one\n');

    await expect(
      putStudioSkillFile(
        {
          ...store,
          run: async () => {
            throw new StaleStagedWriteError();
          },
        },
        {
          scope: 'project',
          name: 'pdf',
          path: 'scripts/run.sh',
          content: 'echo two\n',
          base: 'echo one\n',
        },
      ),
    ).rejects.toMatchObject({
      problem: { status: 409, type: 'urn:openknowledge:error:concurrent-operation' },
    });
  });

  test('a file that disappears during the save is not found, not changed', async () => {
    const { store, ran } = savingRig('echo one\n');

    await expect(
      putStudioSkillFile(
        { ...store, readStoredHead: async () => ({ ok: false, reason: 'not-found' }) },
        {
          scope: 'project',
          name: 'pdf',
          path: 'scripts/run.sh',
          content: 'echo two\n',
          base: 'echo one\n',
        },
      ),
    ).rejects.toMatchObject({ problem: { status: 404 } });
    expect(ran).toEqual([]);
  });

  test('a head with no version still saves when its text matches', async () => {
    const { store, ran } = savingRig('echo one\n');

    await putStudioSkillFile(
      { ...store, readStoredHead: async () => ({ ok: true, content: 'echo one\n' }) },
      {
        scope: 'project',
        name: 'pdf',
        path: 'scripts/run.sh',
        content: 'echo two\n',
        base: 'echo one\n',
      },
    );

    expect(ran).toHaveLength(1);
    expect(ran[0]?.preconditions).toBeUndefined();
  });

  test('a save whose base no longer matches is refused and writes nothing', async () => {
    const { store, ran } = savingRig('echo changed elsewhere\n');

    await expect(
      putStudioSkillFile(store, {
        scope: 'project',
        name: 'pdf',
        path: 'scripts/run.sh',
        content: 'echo two\n',
        base: 'echo one\n',
      }),
    ).rejects.toMatchObject({ problem: { status: 409 } });
    expect(ran).toEqual([]);
  });
});

test('a folder-host install refuses to remove the folder that holds the source', async () => {
  const { store, steps } = folderHostRig();

  await expect(
    installStudioSkill(store, { scope: 'project', name: 'pdf', remove: ['agents'] }),
  ).rejects.toMatchObject({ problem: { status: 400 } });
  expect(steps).toEqual([]);
});

function sourceSkill(
  name: string,
  body = `# ${name}\n`,
  description = `The ${name} skill.`,
): SourceSkill {
  return {
    name,
    description,
    skillMd: `---\nname: ${name}\ndescription: ${description}\nlicense: MIT\nallowed-tools: Bash\nmetadata:\n  pack: tools\n  custom-key: kept\n---\n${body}`,
    body,
    pack: 'tools',
    files: [{ path: 'references/notes.md', bytes: new TextEncoder().encode('notes\n') }],
    contentHash: `sha256:${name}`,
    upstreamSkill: name,
  };
}

async function sourceImportRig(
  skills: readonly SourceSkill[],
  hooks: {
    readonly beforeRun?: (command: string) => Promise<void>;
    readonly failRun?: (command: string) => boolean;
    readonly result?: (name: string) => SourceSkillResult | undefined;
    readonly writeSkillAsset?: StudioSkillStore['writeSkillAsset'];
    readonly acquireFails?: Error;
    readonly acquisition?: { readonly ref?: string; readonly publisher?: string };
  } = {},
) {
  const fs = new InMemoryFs();
  await fs.mkdir('/.agents/skills', { recursive: true });
  await fs.mkdir('/.claude/skills', { recursive: true });
  const bash = new Bash({ fs, cwd: '/' });
  let paths: string[] = [];
  const refresh = async () => {
    paths = (await bash.exec('find /.agents/skills /.claude/skills -type f')).stdout
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => line.slice(1));
  };
  const served = async (): Promise<ServedSkill[]> => {
    const found: ServedSkill[] = [];
    for (const path of paths.filter((candidate) => candidate.endsWith('/SKILL.md'))) {
      const folder = posix.dirname(path);
      const frontmatter = parseFrontmatterRecord(await fs.readFile(`/${path}`)) ?? {};
      found.push({
        name: String(frontmatter.name),
        path: folder,
        copies: [folder],
        servable: true,
        description: String(frontmatter.description ?? ''),
        frontmatter,
        files: [],
      });
    }
    return found;
  };
  const runs: { command: string; summary: string }[] = [];
  const acquired: (readonly string[])[] = [];
  const updates: (readonly SourceSkillWanted[])[] = [];
  const updateSources: string[] = [];
  const answer = (lookups: readonly (readonly [key: string, name: string])[]) => {
    if (hooks.acquireFails !== undefined) throw hooks.acquireFails;
    return {
      ...hooks.acquisition,
      results: new Map(
        lookups.map(([key, name]): [string, SourceSkillResult] => {
          const custom = hooks.result?.(name);
          if (custom !== undefined) return [key, custom];
          const skill = skills.find((candidate) => name === '' || candidate.name === name);
          return [
            key,
            skill === undefined
              ? { kind: 'not-found', available: skills.map((candidate) => candidate.name) }
              : { kind: 'skill', skill },
          ];
        }),
      ),
    };
  };
  const localImports: LocalSkillImports = {
    sources: {
      acquire: async (_source, requested) => {
        acquired.push(requested);
        return answer(
          (requested.length === 0 ? [''] : requested).map((name) => [name, name] as const),
        );
      },
      update: async (source, wanted) => {
        const upstream = wanted.map((want) => want.recordedSkill ?? want.name);
        acquired.push(upstream);
        updates.push(wanted);
        updateSources.push(source);
        return answer(
          wanted.map((want, index) => [want.name, upstream[index] ?? want.name] as const),
        );
      },
      discover: unexpected('discover'),
      preview: unexpected('preview'),
    },
  };
  const store: StudioSkillStore = {
    catalog: {
      listServedSkills: async (filter) =>
        (await served()).filter(
          (skill) => filter?.name === undefined || skill.name === filter.name,
        ),
      listServedSkillsWithRevision: async () => ({ skills: await served(), revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
    paths: () => paths,
    documentPaths: () => paths.map(storedDocumentPath),
    readStoredHead: unexpected('head'),
    documents: noDocuments,
    exclusive: direct,
    run: async (command, summary, preconditions) => {
      runs.push({ command, summary });
      await hooks.beforeRun?.(command);
      await refresh();
      for (const folder of preconditions?.expectedFolders ?? []) {
        const files = paths
          .filter((path) => path.startsWith(`${folder.path}/`))
          .map((path) => path.slice(folder.path.length + 1))
          .sort();
        if (JSON.stringify(files) !== JSON.stringify(folder.files))
          throw new StaleStagedWriteError();
      }
      if (hooks.failRun?.(command)) throw new Error('the store stopped');
      const run = await bash.exec(command);
      await refresh();
      return { kind: 'ran', run } as ExecCallOutcome;
    },
    localImports,
    ...(hooks.writeSkillAsset === undefined ? {} : { writeSkillAsset: hooks.writeSkillAsset }),
  };
  const read = (path: string) => fs.readFile(`/${path}`);
  return { store, read, runs, acquired, updates, updateSources, fs, refresh };
}

describe('create-only brain skills', () => {
  const create = (store: StudioSkillStore) =>
    putStudioSkill(store, {
      scope: 'project',
      name: 'writer',
      createOnly: true,
      frontmatter: { name: 'writer', description: 'Writes.' },
      body: '# Writer\n',
    });

  test('adds the manifest beside existing companion files', async () => {
    const rig = await sourceImportRig([]);
    await rig.fs.mkdir('/.agents/skills/writer/references', { recursive: true });
    await rig.fs.writeFile('/.agents/skills/writer/references/guide.md', 'Guide.');
    await rig.refresh();
    await expect(create(rig.store)).resolves.toMatchObject({ created: true });
    expect(await rig.read('.agents/skills/writer/SKILL.md')).toContain('# Writer');
    expect(await rig.read('.agents/skills/writer/references/guide.md')).toBe('Guide.');
  });

  test('refuses a name taken in another skill root before commit', async () => {
    const rig = await sourceImportRig([], {
      beforeRun: async () => {
        await rig.fs.mkdir('/.claude/skills/writer', { recursive: true });
        await rig.fs.writeFile('/.claude/skills/writer/SKILL.md', sourceSkill('writer').skillMd);
      },
    });
    await expect(create(rig.store)).rejects.toMatchObject({
      problem: { status: 409, type: 'urn:openknowledge:error:document-already-exists' },
    });
    expect(await rig.fs.readdir('/.agents/skills')).toEqual([]);
    expect(await rig.read('.claude/skills/writer/SKILL.md')).toBe(sourceSkill('writer').skillMd);
  });

  test('a companion arriving before commit leaves the name free to retry', async () => {
    const rig = await sourceImportRig([], {
      beforeRun: async () => {
        await rig.fs.mkdir('/.agents/skills/writer', { recursive: true });
        await rig.fs.writeFile('/.agents/skills/writer/guide.md', 'Guide.');
      },
    });
    await expect(create(rig.store)).rejects.toMatchObject({
      problem: { status: 409, type: 'urn:openknowledge:error:concurrent-operation' },
    });
    await expect(create(rig.store)).resolves.toMatchObject({ created: true });
  });
});

test('a brain source import refuses a taken name, writes nothing, and only a replace overwrites in place', async () => {
  const { store, read, runs, fs } = await sourceImportRig([sourceSkill('writer')]);
  const request = { scope: 'project' as const, source: 'acme/tools', skill: 'writer' };

  const first = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
  const runsBefore = runs.length;
  const taken = await importStudioSkill(store, publicSkillFetchTransports(fetch), request).catch(
    (error: unknown) => error,
  );
  const runsAfterRefusal = runs.length;
  const replaced = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
    ...request,
    replace: true,
  });

  expect(first).toMatchObject({
    name: 'writer',
    path: '.agents/skills/writer/SKILL.md',
    created: true,
  });
  expect(taken).toBeInstanceOf(BrainOperationError);
  expect((taken as BrainOperationError).problem).toMatchObject({
    status: 409,
    title: expect.stringContaining('writer'),
  });
  expect(runsAfterRefusal).toBe(runsBefore);
  expect(await fs.readdir('/.agents/skills')).toEqual(['writer']);
  expect(replaced).toMatchObject({
    name: 'writer',
    path: '.agents/skills/writer/SKILL.md',
    created: false,
  });
  expect(replaced.collisionRenamedFrom).toBeNull();
  expect(await read('.agents/skills/writer/references/notes.md')).toBe('notes\n');
});

test('a project source import given a path lands at <path>/<name> when the skill already sits in another folder', async () => {
  const { store, read } = await sourceImportRig([sourceSkill('writer')]);
  const request = { scope: 'project' as const, source: 'acme/tools', skill: 'writer' };

  await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
  const elsewhere = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
    ...request,
    path: '.claude/skills',
  });

  expect(elsewhere).toMatchObject({
    name: 'writer',
    path: '.claude/skills/writer/SKILL.md',
    created: true,
    alreadyImported: false,
  });
  expect(elsewhere.collisionRenamedFrom).toBeNull();
  expect(await read('.claude/skills/writer/references/notes.md')).toBe('notes\n');
});

test('with a path, a source import and an inline import both write into that folder and refuse a same-named skill already there', async () => {
  const intoClaudeSkills = async (
    store: StudioSkillStore,
    request: Parameters<typeof importStudioSkill>[2],
  ) => {
    await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
    const replaced = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
      ...request,
      path: '.claude/skills',
      replace: true,
    });
    const refusal = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
      ...request,
      path: '.claude/skills',
    }).catch((error: unknown) => error);
    return {
      replaced: { name: replaced.name, path: replaced.path, created: replaced.created },
      refusal: refusal instanceof BrainOperationError ? refusal.problem : refusal,
    };
  };
  const source = await sourceImportRig([sourceSkill('writer')]);
  const inline = await sourceImportRig([]);
  const request = { scope: 'project' as const, source: 'acme/tools', skill: 'writer' };

  const fromSource = await intoClaudeSkills(source.store, request);
  const fromInline = await intoClaudeSkills(
    { ...inline.store, localImports: undefined },
    {
      ...request,
      files: [{ path: 'SKILL.md', text: sourceSkill('writer').skillMd }],
    },
  );

  const expected = {
    replaced: { name: 'writer', path: '.claude/skills/writer/SKILL.md', created: true },
    refusal: {
      status: 409,
      type: 'urn:openknowledge:error:document-already-exists',
      title:
        'A skill named writer already exists at .claude/skills/writer. Import with replace to overwrite it.',
    },
  };
  expect(fromSource).toEqual(expected);
  expect(fromInline).toEqual(expected);
});

test('a brain source import keeps every frontmatter key the author wrote', async () => {
  const { store, read } = await sourceImportRig([sourceSkill('writer')]);

  await importStudioSkill(store, publicSkillFetchTransports(fetch), {
    scope: 'project',
    source: 'acme/tools',
    skill: 'writer',
  });

  const skillMd = await read('.agents/skills/writer/SKILL.md');
  expect(skillMd).toBe(sourceSkill('writer').skillMd);
  expect(parseFrontmatterRecord(skillMd)).toEqual({
    name: 'writer',
    description: 'The writer skill.',
    license: 'MIT',
    'allowed-tools': 'Bash',
    metadata: { pack: 'tools', 'custom-key': 'kept' },
  });
});

test.each([
  ['has no description', '---\nname: writer\nlicense: MIT\n---\n# writer\n'],
  [
    'has a description that is not text',
    '---\nname: writer\ndescription: 42\nlicense: MIT\n---\n# writer\n',
  ],
])(
  'a brain source import whose upstream frontmatter %s keeps its other keys and writes an empty description',
  async (_problem, skillMd) => {
    const { store, read } = await sourceImportRig([
      { ...sourceSkill('writer'), skillMd, description: '', pack: undefined },
    ]);

    await importStudioSkill(store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });

    expect(parseFrontmatterRecord(await read('.agents/skills/writer/SKILL.md'))).toEqual({
      name: 'writer',
      description: '',
      license: 'MIT',
    });
  },
);

test('a brain source import of a SKILL.md with no frontmatter writes one with its name and description', async () => {
  const { store, read } = await sourceImportRig([
    { ...sourceSkill('writer'), skillMd: '# writer\n', description: '', pack: undefined },
  ]);

  const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
    scope: 'project',
    source: 'acme/tools',
    skill: 'writer',
  });

  const skillMd = await read('.agents/skills/writer/SKILL.md');
  expect({
    frontmatter: parseFrontmatterRecord(skillMd),
    body: stripFrontmatter(skillMd).body,
    warnings: imported.warnings,
  }).toEqual({
    frontmatter: { name: 'writer', description: '' },
    body: '# writer\n',
    warnings: [],
  });
});

test('a brain source import whose frontmatter lacks a description and is too large to edit says what it dropped', async () => {
  const skillMd = `---\nname: writer\nlicense: MIT\nnotes: ${'x'.repeat(70_000)}\n---\n# writer\n`;
  const { store, read } = await sourceImportRig([{ ...sourceSkill('writer'), skillMd }]);

  const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
    scope: 'project',
    source: 'acme/tools',
    skill: 'writer',
  });

  expect(imported.warnings).toEqual([
    "The frontmatter of writer's SKILL.md is too large to edit, so its other frontmatter keys were not kept: only its name and description were written. Fix the frontmatter at the source, then update the skill.",
  ]);
  expect(parseFrontmatterRecord(await read('.agents/skills/writer/SKILL.md'))).toEqual({
    name: 'writer',
    description: 'The writer skill.',
    metadata: { pack: 'tools' },
  });
});

test.each([
  {
    installed:
      '---\nname: writer\ndescription: The writer skill.\nmetadata:\n  pack: tools\n---\n# writer\n',
    label: 'the same skill written before imports kept its frontmatter',
    linked: true,
  },
  {
    installed: '---\nname: writer\ndescription: Another writer.\n---\n# writer\n',
    label: 'a different skill of the same name',
    linked: false,
  },
])(
  'a source import into a second folder beside $label links to it only when it is the same skill',
  async ({ installed, linked }) => {
    const rig = await sourceImportRig([sourceSkill('writer')]);
    await rig.fs.mkdir('/.agents/skills/writer/references', { recursive: true });
    await rig.fs.writeFile('/.agents/skills/writer/SKILL.md', installed);
    await rig.fs.writeFile('/.agents/skills/writer/references/notes.md', 'notes\n');
    await rig.refresh();
    const created: string[] = [];
    const store: StudioSkillStore = {
      ...rig.store,
      readStoredHead: async () => ({ ok: false }) as never,
      catalog: {
        ...rig.store.catalog,
        readServedSkill: async (folder) => {
          const [skill] = await rig.store.catalog.listServedSkills({ name: 'writer' });
          if (skill === undefined) return undefined;
          const files = await Promise.all(
            ['SKILL.md', 'references/notes.md'].map(async (rel) => ({
              path: storedDocumentPath(`${folder}/${rel}`),
              text: await rig.read(`${folder}/${rel}`),
            })),
          );
          return { skill, files };
        },
      },
      links: {
        create: async (path, target) => {
          created.push(`${path} -> ${target}`);
          return undefined;
        },
        remove: unexpected('link remove'),
        list: () => [],
        real: () => undefined,
        rename: unexpected('link rename'),
        repoint: unexpected('link repoint'),
      },
    };

    const outcome = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
      path: '.claude/skills',
    }).then(
      (imported) => imported.path,
      (error: unknown) => (error instanceof BrainOperationError ? error.problem.title : error),
    );

    expect({ outcome, created }).toEqual(
      linked
        ? {
            outcome: '.agents/skills/writer/SKILL.md',
            created: ['.claude/skills/writer -> ../../.agents/skills/writer'],
          }
        : {
            outcome:
              '.agents/skills/writer already holds a different skill named writer. Nothing was written.',
            created: [],
          },
    );
  },
);

test('a project source import whose folder another import claims first answers 409 and leaves that skill alone', async () => {
  let raced = false;
  const rig = await sourceImportRig([sourceSkill('writer')], {
    beforeRun: async (command) => {
      if (raced || !command.includes('.agents/skills/writer/')) return;
      raced = true;
      await rig.fs.mkdir('/.agents/skills/writer', { recursive: true });
      await rig.fs.writeFile(
        '/.agents/skills/writer/SKILL.md',
        '---\nname: writer\ndescription: Other.\n---\n',
      );
    },
  });

  await expect(
    importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    }),
  ).rejects.toMatchObject({ problem: { status: 409 } });
  expect({
    folders: await rig.fs.readdir('/.agents/skills'),
    other: await rig.read('.agents/skills/writer/SKILL.md'),
  }).toEqual({
    folders: ['writer'],
    other: '---\nname: writer\ndescription: Other.\n---\n',
  });
});

test('a project source import refuses a name whose folder holds files that are not a skill', async () => {
  const rig = await sourceImportRig([sourceSkill('writer')]);
  await rig.fs.mkdir('/.agents/skills/writer', { recursive: true });
  await rig.fs.writeFile('/.agents/skills/writer/notes.md', 'left over\n');
  await rig.refresh();

  const refusal = await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
    scope: 'project',
    source: 'acme/tools',
    skill: 'writer',
  }).catch((error: unknown) => error);

  expect((refusal as BrainOperationError).problem).toMatchObject({
    status: 409,
    title: expect.stringContaining('the name writer is taken'),
  });
  expect(rig.runs).toEqual([]);
  expect(await rig.fs.readdir('/.agents/skills/writer')).toEqual(['notes.md']);
});

test('an inline project import still writes into a folder that holds leftover files', async () => {
  const rig = await sourceImportRig([]);
  await rig.fs.mkdir('/.agents/skills/writer', { recursive: true });
  await rig.fs.writeFile('/.agents/skills/writer/notes.md', 'left over\n');
  await rig.refresh();

  const imported = await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
    scope: 'project',
    source: 'acme/tools',
    skill: 'writer',
    files: [{ path: 'SKILL.md', text: '---\nname: writer\ndescription: Inline.\n---\n' }],
  });

  expect({
    path: imported.path,
    skillMd: await rig.read('.agents/skills/writer/SKILL.md'),
    leftover: await rig.read('.agents/skills/writer/notes.md'),
  }).toEqual({
    path: '.agents/skills/writer/SKILL.md',
    skillMd: '---\nname: writer\ndescription: Inline.\n---\n',
    leftover: 'left over\n',
  });
});

test.each([
  [
    'one skill',
    {
      result: (): SourceSkillResult => ({
        kind: 'failed',
        error: new SkillFetchError('index unreachable'),
      }),
    },
  ],
  ['its listing', { acquireFails: new SkillFetchError('index unreachable') }],
])('a brain source import that cannot fetch %s answers the Node refusal', async (_, hooks) => {
  const rig = await sourceImportRig([], hooks);

  await expect(
    importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'example.com',
      skill: 'writer',
    }),
  ).rejects.toMatchObject({
    problem: {
      status: 400,
      title: 'Could not fetch source.',
      options: { detail: 'index unreachable' },
    },
  });
});

test.each([
  [
    'a missing subpath at its listing',
    { acquireFails: new SkillSubpathNotFoundError('subpath not found in repo: tools/writer') },
  ],
  [
    'a missing skill at its listing',
    { acquireFails: new SkillNotFoundError('Website skill index does not contain writer') },
  ],
  [
    'a missing skill for one skill',
    {
      result: (): SourceSkillResult => ({
        kind: 'failed',
        error: new SkillNotFoundError('Website skill index does not contain writer'),
      }),
    },
  ],
])('a brain source import answers not-found for %s', async (_, hooks) => {
  const rig = await sourceImportRig([], hooks);

  await expect(
    importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'example.com',
      skill: 'writer',
    }),
  ).rejects.toMatchObject({
    problem: { status: 404, type: 'urn:openknowledge:error:not-found' },
  });
  expect(rig.runs).toEqual([]);
});

test.each(['listing', 'skill'] as const)(
  'a brain source import answers an unreachable registry as a retryable outage for its %s',
  async (stage) => {
    const error = new SkillRegistryUnreachableError('skills.sh answered HTTP 503.');
    const rig = await sourceImportRig(
      [],
      stage === 'listing' ? { acquireFails: error } : { result: () => ({ kind: 'failed', error }) },
    );

    await expect(
      importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
        scope: 'project',
        source: 'acme/tools',
        skill: 'writer',
      }),
    ).rejects.toMatchObject({
      problem: {
        status: 503,
        type: 'urn:openknowledge:error:registry-unreachable',
        title: error.message,
      },
    });
    expect(rig.runs).toEqual([]);
  },
);

test.each(['listing', 'skill'] as const)(
  'a brain source import preserves the website policy refusal for its %s',
  async (stage) => {
    const error = new WebsiteSkillPolicyError(
      'Trust skills.fixture.example before importing this skill.',
    );
    const rig = await sourceImportRig(
      [],
      stage === 'listing' ? { acquireFails: error } : { result: () => ({ kind: 'failed', error }) },
    );

    await expect(
      importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
        scope: 'project',
        source: 'skills.fixture.example',
        skill: 'writer',
      }),
    ).rejects.toMatchObject({
      problem: {
        status: 400,
        type: 'urn:openknowledge:error:url-not-allowed',
        title: error.message,
      },
    });
    expect(rig.runs).toEqual([]);
  },
);

test('an unnamed brain source import names the skill the source resolved to when it is missing', async () => {
  const rig = await sourceImportRig([], {
    result: () => ({ kind: 'not-found', name: 'resolved', available: ['alpha', 'beta'] }),
  });

  await expect(
    importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
    }),
  ).rejects.toMatchObject({
    problem: { status: 404, options: { detail: '--skill "resolved" not among: alpha, beta.' } },
  });
});

test('a brain source import answers the missing skill with the names the source has', async () => {
  const missing = await sourceImportRig([sourceSkill('writer'), sourceSkill('reader')]);

  await expect(
    importStudioSkill(missing.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'editor',
    }),
  ).rejects.toMatchObject({
    problem: {
      status: 404,
      title: 'Named skill not in source.',
      options: { detail: '--skill "editor" not among: writer, reader.' },
    },
  });
});

test('a project bulk row for an import that stopped partway names the leftover folder once', async () => {
  const rig = await sourceImportRig(
    [
      {
        ...sourceSkill('writer'),
        files: [{ path: 'logo.png', bytes: new Uint8Array([0, 255, 0]) }],
      },
    ],
    {
      writeSkillAsset: async () => {
        throw new BrainOperationError({
          status: 403,
          type: 'urn:openknowledge:error:forbidden',
          title: 'The skill file write is no longer authorized.',
        });
      },
      failRun: (command) => command.startsWith('rm -rf') && command.includes('ok-import-'),
    },
  );

  const bulk = await importStudioSkillsBulk(rig.store, publicSkillFetchTransports(fetch), {
    scope: 'project',
    source: 'acme/tools',
    skills: ['writer'],
  });

  expect(bulk.results).toEqual([
    {
      requested: 'writer',
      status: 'failed',
      error: expect.stringMatching(
        /^The skill file write is no longer authorized\. The staged copy could not be removed and is left at \.agents\/skills\/ok-import-[0-9a-f-]+\.$/,
      ),
      warnings: [],
      warningCodes: [],
    },
  ]);
});

test.each([
  {
    error: new WebsiteSkillPolicyError('Trust skills.fixture.example before importing this skill.'),
    status: 'failed',
  },
  { error: new SkillFetchError('The skill file was not found.'), status: 'not-found' },
])('a brain bulk import reports $status for $error.constructor.name', async ({ error, status }) => {
  const rig = await sourceImportRig([], { result: () => ({ kind: 'failed', error }) });

  const bulk = await importStudioSkillsBulk(rig.store, publicSkillFetchTransports(fetch), {
    scope: 'project',
    source: 'skills.fixture.example',
    skills: ['writer'],
  });

  expect(bulk).toEqual({
    results: [
      {
        requested: 'writer',
        status,
        ...(status === 'failed' ? { error: error.message } : {}),
        warnings: [],
        warningCodes: [],
      },
    ],
    imported: 0,
    alreadyImported: 0,
    failed: 1,
  });
  expect(rig.runs).toEqual([]);
});

test('a brain bulk import carries the summary and the warnings and records a failed skill as a row', async () => {
  const rig = await sourceImportRig([sourceSkill('claude-helper'), sourceSkill('writer')], {
    failRun: (command) => command.includes('.agents/skills/writer'),
  });

  const bulk = await importStudioSkillsBulk(rig.store, publicSkillFetchTransports(fetch), {
    scope: 'project',
    source: 'acme/tools',
    skills: ['claude-helper', 'writer', 'missing'],
    summary: 'bring the tools in',
  });

  expect(bulk).toEqual({
    results: [
      {
        requested: 'claude-helper',
        status: 'imported',
        name: 'claude-helper',
        warnings: [expect.any(String)],
        warningCodes: ['skill_name_vendor_word'],
      },
      {
        requested: 'writer',
        status: 'failed',
        error: 'the store stopped',
        warnings: [],
        warningCodes: [],
      },
      { requested: 'missing', status: 'not-found', warnings: [], warningCodes: [] },
    ],
    imported: 1,
    alreadyImported: 0,
    failed: 2,
  });
  expect([...new Set(rig.runs.map((run) => run.summary))]).toEqual(['bring the tools in']);
});

function withLock(store: StudioSkillStore, brainDir: string): StudioSkillStore {
  return {
    ...store,
    provenance: studioSkillProvenanceHost(
      createSkillProvenance({
        projectDir: brainDir,
        contentDir: brainDir,
        skillsHome: join(brainDir, 'home'),
        pluginSkillsByName: () => new Map(),
        log: getLogger('studio-writes-test'),
      }),
    ).forStore({ ...store, importedBy: 'test-writer', authority: async () => undefined }),
  };
}

async function inBrain(run: (brainDir: string) => Promise<void>): Promise<void> {
  const brainDir = mkdtempSync(join(tmpdir(), 'ok-studio-import-lock-'));
  try {
    await run(brainDir);
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
}

const lockedSkills = (brainDir: string) =>
  JSON.parse(readFileSync(skillsLockPath(brainDir), 'utf-8')).skills;

test('a brain source import records where it came from in the brain lock', () =>
  inBrain(async (brainDir) => {
    const rig = await sourceImportRig(
      [{ ...sourceSkill('writer'), upstreamSkill: 'Writer', subpath: 'skills/writer' }],
      { acquisition: { ref: 'abc123', publisher: 'acme' } },
    );
    const store = withLock(rig.store, brainDir);

    const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });

    expect(imported).toMatchObject({ name: 'writer', warnings: [] });
    expect(lockedSkills(brainDir)).toEqual({
      writer: {
        source: 'acme/tools',
        ref: 'abc123',
        contentHash: 'sha256:writer',
        files: ['references/notes.md'],
        publisher: 'acme',
        importedAt: expect.any(String),
        importedBy: 'test-writer',
        skill: 'Writer',
        subpath: 'skills/writer',
      },
    });
  }));

test('a source import records its installed version, and keeps each warning code beside its own warning', () =>
  inBrain(async (brainDir) => {
    const rig = await sourceImportRig([sourceSkill('claude-helper')]);
    const requests: SkillBaselineRequest[] = [];
    const store: StudioSkillStore = {
      ...withLock(rig.store, brainDir),
      recordBaseline: async (request) => {
        requests.push(request);
        return { ok: false, reason: 'storage-failed' };
      },
    };

    const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'claude-helper',
    });

    expect(imported).toMatchObject({ name: 'claude-helper' });
    expect(imported.collisionRenamedFrom).toBeNull();
    expect(requests).toEqual([
      {
        name: 'claude-helper',
        folder: '.agents/skills/claude-helper',
        trigger: 'import',
      },
    ]);
    expect(imported.warningCodes).toEqual([
      'skill_name_vendor_word',
      'skill_baseline_not_recorded',
    ]);
    expect(imported.warnings).toEqual([
      expect.stringContaining('"claude"'),
      'claude-helper was imported, but its installed version was not recorded because version history could not be written, so it cannot be reverted to its installed version. To record it, delete "claude-helper" and import it again.',
    ]);
    expect(lockedSkills(brainDir)['claude-helper']).not.toHaveProperty('baselineRef');
  }));

test('a move into the brain records the moved skill as its installed version, or names why it could not', () =>
  inBrain(async (brainDir) => {
    const rig = await sourceImportRig([]);
    const requests: SkillBaselineRequest[] = [];
    const recorded: StudioSkillStore = {
      ...withLock(rig.store, brainDir),
      recordBaseline: async (request) => {
        requests.push(request);
        return { ok: true, baselineRef: 'a.moved', recorded: true };
      },
    };
    const refused: StudioSkillStore = {
      ...withLock(rig.store, brainDir),
      recordBaseline: async () => ({ ok: false, reason: 'too-large' }),
    };

    expect(await recordMoveBaseline(recorded, 'notes', '.agents/skills/notes')).toEqual({
      baselineRef: 'a.moved',
    });
    expect(requests).toEqual([{ name: 'notes', folder: '.agents/skills/notes', trigger: 'move' }]);
    expect(await recordMoveBaseline(refused, 'notes', '.agents/skills/notes')).toEqual({
      warning:
        'notes moved into the brain, but its installed version was not recorded because it is larger than version history keeps, so it cannot be reverted to its installed version.',
    });
    expect(await recordMoveBaseline(rig.store, 'notes', '.agents/skills/notes')).toEqual({});
  }));

test('a source import names one step to record what it could not, and names replace only when the request replaced', () =>
  inBrain(async (brainDir) => {
    const rig = await sourceImportRig([sourceSkill('writer')]);
    const store: StudioSkillStore = {
      ...withLock(rig.store, brainDir),
      recordBaseline: async () => ({ ok: false, reason: 'storage-failed' }),
    };
    mkdirSync(dirname(skillsLockPath(brainDir)), { recursive: true });
    writeFileSync(skillsLockPath(brainDir), '{ not json');
    const request = { scope: 'project' as const, source: 'acme/tools', skill: 'writer' };

    const fresh = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
    const replaced = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
      ...request,
      replace: true,
    });

    expect(fresh).toMatchObject({ name: 'writer', created: true });
    expect(fresh.warningCodes).toEqual([
      'skill_baseline_not_recorded',
      'skill_source_not_recorded',
    ]);
    expect(fresh.warnings).toEqual([
      expect.stringMatching(/ To record it, delete "writer" and import it again\.$/),
      expect.stringMatching(/To record its source, delete "writer" and import it again\.$/),
    ]);
    expect(outsideTempDir(fresh.warnings.join('\n'))).not.toContain('replace');
    expect(replaced).toMatchObject({ name: 'writer', created: false });
    expect(replaced.warnings).toEqual([
      expect.stringMatching(/ To record it, import it again with replace\.$/),
      expect.stringMatching(/To record its source, import it again with replace\.$/),
    ]);
  }));

test('a repeated brain source import of unchanged content answers already imported and writes nothing, and a replace still writes', () =>
  inBrain(async (brainDir) => {
    const rig = await sourceImportRig([sourceSkill('writer')], {
      acquisition: { ref: 'abc123' },
    });
    const store = withLock(rig.store, brainDir);
    const request = { scope: 'project' as const, source: 'acme/tools', skill: 'writer' };

    await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
    const runs = rig.runs.length;
    const again = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
    const bulk = await importStudioSkillsBulk(store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skills: ['writer'],
    });
    const written = rig.runs.length;
    const replaced = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
      ...request,
      replace: true,
    });

    expect(again).toEqual({
      name: 'writer',
      path: '.agents/skills/writer/SKILL.md',
      created: false,
      alreadyImported: true,
      collisionRenamedFrom: null,
      provenance: {
        source: 'acme/tools',
        ref: 'abc123',
        contentHash: 'sha256:writer',
        publisher: null,
      },
      warnings: [],
      warningCodes: [],
    });
    expect(bulk).toMatchObject({
      results: [{ requested: 'writer', status: 'already-imported', name: 'writer' }],
      alreadyImported: 1,
    });
    expect(written).toBe(runs);
    expect(replaced).toMatchObject({ name: 'writer', created: false, alreadyImported: false });
    expect(rig.runs.length).toBeGreaterThan(written);
    expect(Object.keys(lockedSkills(brainDir))).toEqual(['writer']);
  }));

test('a repeated inline import of the same bundle answers already imported instead of refusing the taken name', () =>
  inBrain(async (brainDir) => {
    const rig = await sourceImportRig([]);
    const store = withLock({ ...rig.store, localImports: undefined }, brainDir);
    const request = {
      scope: 'project' as const,
      source: 'acme/tools',
      skill: 'pdf',
      files: [{ path: 'SKILL.md', text: '---\nname: pdf\ndescription: PDF.\n---\n\n# PDF\n' }],
    };

    const first = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
    const again = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);

    expect(first).toMatchObject({ created: true, alreadyImported: false });
    expect(again).toMatchObject({
      name: 'pdf',
      path: first.path,
      created: false,
      alreadyImported: true,
      provenance: first.provenance,
    });
  }));

test('a skill already imported into one folder is imported again into the folder a path names, from a source or an inline bundle', () =>
  inBrain(async (brainDir) => {
    const source = await sourceImportRig([sourceSkill('writer')]);
    const inline = await sourceImportRig([]);
    const request = { scope: 'project' as const, source: 'acme/tools', skill: 'writer' };
    const again = async (
      store: StudioSkillStore,
      first: Parameters<typeof importStudioSkill>[2],
    ) => {
      await importStudioSkill(store, publicSkillFetchTransports(fetch), first);
      const elsewhere = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
        ...first,
        path: '.claude/skills',
      });
      return {
        name: elsewhere.name,
        path: elsewhere.path,
        created: elsewhere.created,
        alreadyImported: elsewhere.alreadyImported,
      };
    };

    const fromSource = await again(withLock(source.store, join(brainDir, 'source')), request);
    const fromInline = await again(
      withLock({ ...inline.store, localImports: undefined }, join(brainDir, 'inline')),
      { ...request, files: [{ path: 'SKILL.md', text: sourceSkill('writer').skillMd }] },
    );

    const expected = {
      name: 'writer',
      path: '.claude/skills/writer/SKILL.md',
      created: true,
      alreadyImported: false,
    };
    expect(fromSource).toEqual(expected);
    expect(fromInline).toEqual(expected);
    expect(await source.read('.claude/skills/writer/references/notes.md')).toBe('notes\n');
    expect(await inline.read('.claude/skills/writer/SKILL.md')).toContain('# writer');
  }));

test('a brain source import over a lock that cannot be read still imports, and the recovery step it names records the source', () =>
  inBrain(async (brainDir) => {
    mkdirSync(skillsLockPath(brainDir), { recursive: true });
    const rig = await sourceImportRig([sourceSkill('writer')]);
    const store = withLock(rig.store, brainDir);
    const request = { scope: 'project' as const, source: 'acme/tools', skill: 'writer' };

    const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
    rmSync(skillsLockPath(brainDir), { recursive: true });
    await rig.fs.rm('/.agents/skills/writer', { recursive: true });
    await rig.refresh();
    const recovered = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);

    expect(imported).toMatchObject({ name: 'writer', created: true });
    expect(await rig.read('.agents/skills/writer/references/notes.md')).toBe('notes\n');
    expect(imported.warnings).toEqual([
      expect.stringMatching(
        /could not be recorded \(.*\), so it cannot be updated from its source\. To record its source, delete "writer" and import it again\.$/,
      ),
    ]);
    expect(recovered).toMatchObject({ name: 'writer', created: true, warnings: [] });
    expect(Object.keys(lockedSkills(brainDir))).toEqual(['writer']);
  }));

test('a source import that replaced a skill and could not record its source names an in-place retry that records it', () =>
  inBrain(async (brainDir) => {
    mkdirSync(skillsLockPath(brainDir), { recursive: true });
    const rig = await sourceImportRig([sourceSkill('writer')]);
    await ownSkill(rig, 'writer');
    const store = withLock(rig.store, brainDir);
    const request = {
      scope: 'project' as const,
      source: 'acme/tools',
      skill: 'writer',
      replace: true,
    };

    const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
    rmSync(skillsLockPath(brainDir), { recursive: true });
    const recovered = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);

    expect(imported).toMatchObject({ name: 'writer', created: false });
    expect(imported.warnings).toEqual([
      expect.stringMatching(/To record its source, import it again with replace\.$/),
    ]);
    expect(outsideTempDir(imported.warnings[0])).not.toContain('delete');
    expect(recovered).toMatchObject({ name: 'writer', created: false, warnings: [] });
    expect(Object.keys(lockedSkills(brainDir))).toEqual(['writer']);
    expect(await rig.read('.agents/skills/writer/references/notes.md')).toBe('notes\n');
  }));

async function ownSkill(rig: Awaited<ReturnType<typeof sourceImportRig>>, name: string) {
  await rig.fs.mkdir(`/.agents/skills/${name}`, { recursive: true });
  await rig.fs.writeFile(`/.agents/skills/${name}/SKILL.md`, `---\nname: ${name}\n---\nMine.\n`);
  await rig.refresh();
}

test('an earlier import of the same skill answers already imported, and a deleted one is imported again', () =>
  inBrain(async (brainDir) => {
    const rig = await sourceImportRig([sourceSkill('writer')]);
    const store = withLock(rig.store, brainDir);
    const request = { scope: 'project' as const, source: 'acme/tools', skill: 'writer' };

    const first = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
    const runsAfterFirst = rig.runs.length;
    const again = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);
    const runsAfterAgain = rig.runs.length;
    await rig.fs.rm('/.agents/skills/writer', { recursive: true });
    await rig.refresh();
    const afterDelete = await importStudioSkill(store, publicSkillFetchTransports(fetch), request);

    expect(first).toMatchObject({ name: 'writer', created: true });
    expect(again).toMatchObject({
      name: 'writer',
      path: '.agents/skills/writer/SKILL.md',
      alreadyImported: true,
    });
    expect(runsAfterAgain).toBe(runsAfterFirst);
    expect(afterDelete).toMatchObject({ name: 'writer', created: true, alreadyImported: false });
  }));

const sourceFile = (path: string, text: string) => ({
  path,
  bytes: new TextEncoder().encode(text),
});

async function reimportRig(
  upstream: SourceSkill[],
  brainDir: string,
  acquisition: { ref?: string } = { ref: 'v1' },
) {
  const rig = await sourceImportRig(upstream, { acquisition });
  const served: StudioSkillStore = {
    ...rig.store,
    catalog: {
      ...rig.store.catalog,
      readServedSkill: async (folder) => {
        const [skill] = (await rig.store.catalog.listServedSkills()).filter(
          (candidate) => candidate.path === folder,
        );
        if (skill === undefined) return undefined;
        const inFolder = rig.store.paths().filter((path) => path.startsWith(`${folder}/`));
        return {
          skill,
          files: await Promise.all(
            inFolder.map(async (path) => ({
              path: storedDocumentPath(path),
              text: await rig.read(path),
            })),
          ),
        };
      },
    },
    readStoredHead: async () => ({ ok: false, reason: 'not-found' }),
  };
  const store = withLock(served, brainDir);
  if (!reimportsFromSource(store)) throw new Error('the rig cannot update skills from a source');
  const folderFiles = (name: string) =>
    rig.store
      .paths()
      .filter((path) => path.startsWith(`.agents/skills/${name}/`))
      .sort();
  return { ...rig, store, folderFiles };
}

const writerV1 = (): SourceSkill => ({
  ...sourceSkill('writer'),
  files: [sourceFile('references/notes.md', 'notes\n'), sourceFile('references/old.md', 'old\n')],
});

const writerV2 = (): SourceSkill => ({
  ...sourceSkill('writer', '# Writer, revised\n', 'The revised writer.'),
  files: [
    sourceFile('references/notes.md', 'notes, revised\n'),
    sourceFile('references/new.md', 'new\n'),
  ],
  contentHash: 'sha256:writer-2',
});

test('a brain skill update rewrites it from its recorded source, keeps the files the user added and records the new version', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const acquisition = { ref: 'v1' };
    const rig = await reimportRig(upstream, brainDir, acquisition);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    await rig.fs.writeFile('/.agents/skills/writer/mine.md', 'my notes\n');
    await rig.refresh();
    const importedHash = lockedSkills(brainDir).writer.localHash;
    upstream[0] = writerV2();
    acquisition.ref = 'v2';

    const result = await reimportStudioSkill(rig.store, { scope: 'project', name: 'writer' });

    expect(result).toEqual({
      name: 'writer',
      updated: true,
      source: 'acme/tools',
    });
    expect(await rig.read('.agents/skills/writer/SKILL.md')).toBe(writerV2().skillMd);
    expect(rig.folderFiles('writer')).toEqual([
      '.agents/skills/writer/SKILL.md',
      '.agents/skills/writer/mine.md',
      '.agents/skills/writer/references/new.md',
      '.agents/skills/writer/references/notes.md',
    ]);
    expect(await rig.read('.agents/skills/writer/references/notes.md')).toBe('notes, revised\n');
    expect(await rig.read('.agents/skills/writer/mine.md')).toBe('my notes\n');
    const recorded = lockedSkills(brainDir).writer;
    expect(recorded).toMatchObject({
      source: 'acme/tools',
      ref: 'v2',
      contentHash: 'sha256:writer-2',
      files: ['references/notes.md', 'references/new.md'],
    });
    expect(recorded.localHash).toEqual(expect.any(String));
    expect(recorded.localHash).not.toBe(importedHash);
  }));

test('a brain skill update whose source has not changed reports it up to date and writes nothing', () =>
  inBrain(async (brainDir) => {
    const rig = await reimportRig([writerV1()], brainDir);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    const runs = rig.runs.length;
    const lock = readFileSync(skillsLockPath(brainDir), 'utf-8');

    const result = await reimportStudioSkill(rig.store, { scope: 'project', name: 'writer' });

    expect(result).toMatchObject({ name: 'writer', updated: false, source: 'acme/tools' });
    expect(rig.runs.length).toBe(runs);
    expect(readFileSync(skillsLockPath(brainDir), 'utf-8')).toBe(lock);
  }));

async function forkUpdateRig(brainDir: string) {
  const upstream = [writerV2()];
  const rig = await reimportRig(upstream, brainDir);
  const baselines = recordingBaselines(rig.read, { ok: true });
  const store = { ...rig.store, recordBaseline: baselines.recordBaseline };
  await importStudioSkill(store, fetch, {
    scope: 'project',
    source: 'acme/tools',
    skill: 'writer',
  });
  const folder = '.claude/skills/writer';
  await rig.fs.mkdir(`/${folder}`, { recursive: true });
  await rig.fs.writeFile(`/${folder}/SKILL.md`, writerV1().skillMd);
  await rig.fs.writeFile(`/${folder}/local.md`, 'Local notes.\n');
  await rig.refresh();
  const fork = { scope: 'project' as const, name: 'writer', folder };
  return { rig, store, fork, folder, upstream, baselines };
}

test('a fork compares and updates its own files without changing the preferred copy’s import record', () =>
  inBrain(async (brainDir) => {
    const { rig, store, fork, folder, upstream, baselines } = await forkUpdateRig(brainDir);
    const lock = lockedSkills(brainDir).writer;
    expect(await reimportStudioSkill(store, { ...fork, dryRun: true })).toMatchObject({
      updated: true,
      localBody: writerV1().body,
      upstreamBody: writerV2().body,
    });
    expect(await rig.read(`${folder}/SKILL.md`)).toBe(writerV1().skillMd);
    expect(await reimportStudioSkill(store, fork)).toMatchObject({ updated: true });
    expect(await rig.read(`${folder}/SKILL.md`)).toBe(writerV2().skillMd);
    expect(await rig.read(`${folder}/local.md`)).toBe('Local notes.\n');
    expect(await reimportStudioSkill(store, fork)).toMatchObject({ updated: false });
    upstream[0] = writerV1();
    expect(await reimportStudioSkill(store, fork)).toMatchObject({ updated: true });
    expect(await rig.read(`${folder}/references/new.md`)).toBe('new\n');
    expect(lockedSkills(brainDir).writer).toEqual(lock);
    expect(baselines.requests.map(({ trigger }) => trigger)).toEqual(['import']);
  }));

test.each([
  ['notes.md', 'notes.md/guide.md'],
  ['scripts/setup/local.sh', 'scripts/setup'],
  ['assets/logo.png', 'assets/logo.png/alt.md'],
])('a fork keeps %s when an upstream path needs %s', (local, incoming) =>
  inBrain(async (brainDir) => {
    const { rig, store, fork, folder, upstream } = await forkUpdateRig(brainDir);
    const path = `${folder}/${local}`;
    await rig.fs.mkdir(`/${posix.dirname(path)}`, { recursive: true });
    await rig.fs.writeFile(`/${path}`, 'Local');
    await rig.refresh();
    upstream[0] = { ...writerV2(), files: [sourceFile(incoming, 'Upstream')] };
    const before = rig.runs.length;
    const writeSkillAsset = vi.fn();
    for (const dryRun of [false, true]) {
      await expect(
        reimportStudioSkill({ ...store, writeSkillAsset }, { ...fork, dryRun }),
      ).rejects.toMatchObject({
        problem: { status: 409, type: 'urn:openknowledge:error:document-already-exists' },
      });
    }
    expect(rig.runs.length).toBe(before);
    expect(writeSkillAsset).not.toHaveBeenCalled();
    expect(await rig.read(path)).toBe('Local');
  }),
);

test('a fork that becomes preferred during the source fetch is not updated with the old selection', () =>
  inBrain(async (brainDir) => {
    const { rig, store, fork, folder } = await forkUpdateRig(brainDir);
    const sources = store.localImports.sources;
    const update: typeof sources.update = async (source, wanted) => {
      await rig.fs.rm('/.agents/skills/writer', { recursive: true });
      await rig.refresh();
      return sources.update(source, wanted);
    };
    const changing = { ...store, localImports: { sources: { ...sources, update } } };
    const before = rig.runs.length;
    await expect(reimportStudioSkill(changing, fork)).rejects.toMatchObject({
      problem: { status: 409, type: 'urn:openknowledge:error:concurrent-operation' },
    });
    expect(rig.runs.length).toBe(before);
    expect(await rig.read(`${folder}/SKILL.md`)).toBe(writerV1().skillMd);
  }));

test('an unreadable upstream companion in the selected fork is a storage error', () =>
  inBrain(async (brainDir) => {
    const { rig, store, fork, folder, upstream } = await forkUpdateRig(brainDir);
    const path = 'assets/logo.png';
    upstream[0] = { ...writerV2(), files: [sourceFile(path, 'Upstream')] };
    const catalog: SkillCatalog = {
      ...store.catalog,
      readServedSkill: async (dir) => {
        const original = await store.catalog.readServedSkill(dir);
        if (dir !== folder || !original) return original;
        return {
          ...original,
          assets: [{ path: `${dir}/${path}`, kind: 'asset', size: 1, digest: 'sha256:a' }],
        };
      },
      readServedSkillBytes: async () => undefined,
    };
    const before = rig.runs.length;
    for (const dryRun of [true, false]) {
      await expect(
        reimportStudioSkill({ ...store, catalog }, { ...fork, dryRun }),
      ).rejects.toMatchObject({
        problem: { status: 503, type: 'urn:openknowledge:error:storage-error' },
      });
    }
    expect(rig.runs.length).toBe(before);
  }));

test('a dry run of a brain skill update returns both bodies and changes nothing', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const rig = await reimportRig(upstream, brainDir);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    const runs = rig.runs.length;
    const lock = readFileSync(skillsLockPath(brainDir), 'utf-8');
    upstream[0] = writerV2();

    const result = await reimportStudioSkill(rig.store, {
      scope: 'project',
      name: 'writer',
      dryRun: true,
    });

    expect(result).toEqual({
      name: 'writer',
      updated: true,
      source: 'acme/tools',
      localBody: '# writer\n',
      upstreamBody: '# Writer, revised\n',
    });
    expect(rig.runs.length).toBe(runs);
    expect(readFileSync(skillsLockPath(brainDir), 'utf-8')).toBe(lock);
  }));

test.each([
  ['a skill that is not installed', 'ghost', { status: 404, options: { detail: 'SKILL_ABSENT' } }],
  [
    'a skill with no recorded source',
    'local-only',
    { status: 400, options: { detail: 'NOT_IMPORTED' } },
  ],
  [
    "one of OpenKnowledge's own skills",
    'open-knowledge',
    {
      status: 400,
      title:
        "open-knowledge is one of OpenKnowledge's own skills and does not update from a source, so nothing was changed.",
    },
  ],
])('a brain skill update refuses %s and writes nothing', (_label, name, problem) =>
  inBrain(async (brainDir) => {
    const rig = await reimportRig([writerV1()], brainDir);
    await rig.fs.mkdir('/.agents/skills/local-only', { recursive: true });
    await rig.fs.writeFile(
      '/.agents/skills/local-only/SKILL.md',
      '---\nname: local-only\ndescription: Mine.\n---\n',
    );
    await rig.refresh();

    await expect(reimportStudioSkill(rig.store, { scope: 'project', name })).rejects.toMatchObject({
      problem,
    });
    expect(rig.acquired).toEqual([]);
    expect(rig.runs).toEqual([]);
  }),
);

test.each([
  'inkeep/open-knowledge-skills',
  'inkeep/openknowledge-plugins',
  'inkeep/open-knowledge-plugins',
])(
  'open-knowledge-write-skill is added to a desktop brain from %s and updates from it like any registry skill',
  (repo) =>
    inBrain(async (brainDir) => {
      const name = 'open-knowledge-write-skill';
      const upstream = [sourceSkill(name)];
      const rig = await reimportRig(upstream, brainDir);
      const store = { ...rig.store, local: localHost() };

      const imported = await importStudioSkill(store, publicSkillFetchTransports(fetch), {
        scope: 'project',
        source: repo,
        skill: name,
      });
      await rig.refresh();
      upstream[0] = {
        ...sourceSkill(name, '# Revised\n', 'The revised skill.'),
        contentHash: `sha256:${name}-2`,
      };
      const updated = await reimportStudioSkill(store, { scope: 'project', name });

      expect(imported).toMatchObject({ name, created: true });
      expect(updated).toMatchObject({ name, updated: true, source: repo });
      expect(rig.updateSources).toEqual([repo]);
      expect(await rig.read(`.agents/skills/${name}/SKILL.md`)).toBe(upstream[0].skillMd);
    }),
);

test.each([
  'openknowledge',
  'openknowledge-notes',
  'openknowledge-write-skill',
  'open-knowledge',
  'open-knowledge-notes',
  'open-knowledge-write-skill',
])('a source import still refuses the reserved name %s and writes nothing', (name) =>
  inBrain(async (brainDir) => {
    const rig = await reimportRig([sourceSkill(name)], brainDir);

    await expect(
      importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
        scope: 'project',
        source: 'acme/tools',
        skill: name,
      }),
    ).rejects.toMatchObject({
      problem: { status: 400, title: `${name} is reserved for OpenKnowledge's own skills.` },
    });
    expect(rig.runs).toEqual([]);
  }),
);

test('a brain skill update whose source no longer has the skill names what the source still has', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const rig = await reimportRig(upstream, brainDir);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    const runs = rig.runs.length;
    upstream[0] = sourceSkill('editor');

    await expect(
      reimportStudioSkill(rig.store, { scope: 'project', name: 'writer' }),
    ).rejects.toMatchObject({
      problem: {
        status: 404,
        title: 'Could not locate this skill in its source anymore.',
        options: { detail: 'editor' },
      },
    });
    expect(rig.runs.length).toBe(runs);
  }));

test.each(['listing', 'skill'] as const)(
  'a brain skill update preserves the website policy refusal for its %s',
  (stage) =>
    inBrain(async (brainDir) => {
      const rig = await reimportRig([writerV1()], brainDir);
      await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
        scope: 'project',
        source: 'skills.fixture.example',
        skill: 'writer',
      });
      const error = new WebsiteSkillPolicyError(
        'Trust skills.fixture.example before importing this skill.',
      );
      const store = {
        ...rig.store,
        localImports: {
          ...rig.store.localImports,
          sources: {
            ...rig.store.localImports.sources,
            update: async () => {
              if (stage === 'listing') throw error;
              return {
                results: new Map<string, SourceSkillResult>([
                  ['writer', { kind: 'failed', error }],
                ]),
              };
            },
          },
        },
      };
      const runs = rig.runs.length;
      const lock = readFileSync(skillsLockPath(brainDir), 'utf-8');
      const body = await rig.read('.agents/skills/writer/SKILL.md');

      await expect(
        reimportStudioSkill(store, { scope: 'project', name: 'writer' }),
      ).rejects.toMatchObject({
        problem: {
          status: 400,
          type: 'urn:openknowledge:error:url-not-allowed',
          title: error.message,
        },
      });
      expect(rig.runs).toHaveLength(runs);
      expect(readFileSync(skillsLockPath(brainDir), 'utf-8')).toBe(lock);
      expect(await rig.read('.agents/skills/writer/SKILL.md')).toBe(body);
    }),
);

test('a bulk brain skill update fetches each source once and reports every name', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1(), sourceSkill('reader'), sourceSkill('other')];
    const rig = await reimportRig(upstream, brainDir);
    for (const [source, skill] of [
      ['acme/tools', 'writer'],
      ['acme/tools', 'reader'],
      ['other/tools', 'other'],
    ] as const)
      await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
        scope: 'project',
        source,
        skill,
      });
    await rig.fs.mkdir('/.agents/skills/local-only', { recursive: true });
    await rig.fs.writeFile(
      '/.agents/skills/local-only/SKILL.md',
      '---\nname: local-only\ndescription: Mine.\n---\n',
    );
    await rig.refresh();
    upstream[0] = writerV2();
    const { sources } = rig.store.localImports;
    const store = {
      ...rig.store,
      localImports: {
        ...rig.store.localImports,
        sources: {
          ...sources,
          update: async (source: string, wanted: readonly SourceSkillWanted[]) => {
            if (source === 'other/tools') throw new Error('other/tools is offline');
            return sources.update(source, wanted);
          },
        },
      },
    };
    const fetched = rig.acquired.length;

    const result = await reimportStudioSkillsBulk(store, {
      scope: 'project',
      names: [
        'writer',
        'reader',
        'other',
        'local-only',
        'ghost',
        'Bad Name',
        'open-knowledge',
        'writer',
      ],
    });

    expect(rig.acquired.slice(fetched)).toEqual([['writer', 'reader']]);
    expect(result).toEqual({
      updated: 1,
      upToDate: 1,
      failed: 5,
      results: [
        {
          requested: 'Bad Name',
          status: 'failed',
          error: 'INVALID_NAME',
          warnings: [],
          warningCodes: [],
        },
        {
          requested: 'open-knowledge',
          status: 'failed',
          error:
            "open-knowledge is one of OpenKnowledge's own skills and does not update from a source, so nothing was changed.",
          warnings: [],
          warningCodes: [],
        },
        { requested: 'local-only', status: 'not-found', warnings: [], warningCodes: [] },
        { requested: 'ghost', status: 'not-found', warnings: [], warningCodes: [] },
        {
          requested: 'writer',
          status: 'updated',
          source: 'acme/tools',
          warnings: [],
          warningCodes: [],
        },
        {
          requested: 'reader',
          status: 'up-to-date',
          source: 'acme/tools',
          warnings: [],
          warningCodes: [],
        },
        {
          requested: 'other',
          status: 'failed',
          source: 'other/tools',
          error: 'other/tools is offline',
          warnings: [],
          warningCodes: [],
        },
      ],
    });
    expect(lockedSkills(brainDir).writer.contentHash).toBe('sha256:writer-2');
  }));

test('a marketplace skill update whose upstream frontmatter cannot take the skill name writes it as its source has it and says so', () =>
  inBrain(async (brainDir) => {
    const rig = await reimportRig([writerV1()], brainDir);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    const upstreamMd = `---\nname: writer-renamed\ndescription: The writer skill.\nnotes: ${'x'.repeat(70_000)}\n---\n# Writer, renamed upstream\n`;
    const marketplace = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      return url === 'https://skills.sh/api/download/acme/tools/writer'
        ? Response.json({ files: [{ path: 'SKILL.md', contents: upstreamMd }], hash: 'renamed' })
        : Response.json({ error: 'not_found' }, { status: 404 });
    }) as typeof fetch;

    const result = await reimportStudioSkill(
      { ...rig.store, localImports: undefined },
      { scope: 'project', name: 'writer' },
      publicSkillFetchTransports(marketplace),
    );

    expect(result).toMatchObject({
      updated: true,
      warnings: [
        {
          code: 'skill_frontmatter_not_updated',
          detail:
            'The frontmatter of writer\'s SKILL.md is too large to edit, so its name could not be set to "writer" and it was written as its source has it. Fix the frontmatter at the source, then update the skill.',
        },
      ],
    });
    expect(await rig.read('.agents/skills/writer/SKILL.md')).toBe(upstreamMd);
  }));

test('a brain store that records no import sources answers each name of a bulk update as failed', async () => {
  const rig = await sourceImportRig([sourceSkill('writer')]);
  const store = { ...rig.store, localImports: undefined };

  expect(reimportsFromSource(store)).toBe(false);
  expect(
    await reimportStudioSkillsBulk(store, { scope: 'project', names: ['writer', 'writer'] }),
  ).toEqual({
    updated: 0,
    upToDate: 0,
    failed: 2,
    results: ['writer', 'writer'].map((requested) => ({
      requested,
      status: 'failed',
      error: 'Skills in a brain store record no upstream to update from.',
      warnings: [],
      warningCodes: [],
    })),
  });
  expect(rig.acquired).toEqual([]);
});

test('a project skill update gives its source the folder its lock recorded and records the folder change the source reports', () =>
  inBrain(async (brainDir) => {
    const upstream: SourceSkill[] = [{ ...writerV1(), subpath: 'skills/writer' }];
    const rig = await reimportRig(upstream, brainDir);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    const recordedAtImport = lockedSkills(brainDir).writer.subpath;
    const told = rig.updates.length;

    upstream[0] = { ...writerV2(), folder: { kind: 'clear' } };
    await reimportStudioSkill(rig.store, { scope: 'project', name: 'writer' });
    const afterClear = lockedSkills(brainDir).writer;
    upstream[0] = { ...writerV1(), folder: { kind: 'set', subpath: 'tools/writer' } };
    await reimportStudioSkill(rig.store, { scope: 'project', name: 'writer' });
    const afterSet = lockedSkills(brainDir).writer;
    upstream[0] = writerV2();
    await reimportStudioSkillsBulk(rig.store, { scope: 'project', names: ['writer'] });

    expect({
      recordedAtImport,
      cleared: afterClear.subpath,
      clearedVersion: afterClear.contentHash,
      set: afterSet.subpath,
      kept: lockedSkills(brainDir).writer.subpath,
      told: rig.updates.slice(told),
    }).toEqual({
      recordedAtImport: 'skills/writer',
      cleared: undefined,
      clearedVersion: 'sha256:writer-2',
      set: 'tools/writer',
      kept: 'tools/writer',
      told: [
        [{ name: 'writer', recordedSkill: 'writer', recordedFolder: 'skills/writer' }],
        [{ name: 'writer', recordedSkill: 'writer' }],
        [{ name: 'writer', recordedSkill: 'writer', recordedFolder: 'tools/writer' }],
      ],
    });
  }));

test('a project skill update keeps the folder its lock recorded when its source reports no folder change', () =>
  inBrain(async (brainDir) => {
    const upstream: SourceSkill[] = [{ ...writerV1(), subpath: 'skills/writer' }];
    const rig = await reimportRig(upstream, brainDir);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    upstream[0] = writerV2();

    await reimportStudioSkill(rig.store, { scope: 'project', name: 'writer' });

    expect(lockedSkills(brainDir).writer).toMatchObject({
      subpath: 'skills/writer',
      contentHash: 'sha256:writer-2',
    });
  }));

test('an imported skill renamed afterwards updates from its upstream name', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const rig = await reimportRig(upstream, brainDir);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    for (const path of rig.folderFiles('writer')) {
      const text = await rig.read(path);
      const to = path.replace('.agents/skills/writer/', '.agents/skills/my-writer/');
      await rig.fs.mkdir(`/${posix.dirname(to)}`, { recursive: true });
      await rig.fs.writeFile(
        `/${to}`,
        path.endsWith('/SKILL.md') ? text.replace('name: writer\n', 'name: my-writer\n') : text,
      );
    }
    await rig.fs.rm('/.agents/skills/writer', { recursive: true });
    await rig.refresh();
    await rig.store.provenance.renamed('writer', 'my-writer', '.agents/skills/my-writer');
    upstream[0] = writerV2();
    const fetched = rig.acquired.length;

    const result = await reimportStudioSkill(rig.store, { scope: 'project', name: 'my-writer' });

    expect(rig.acquired.slice(fetched)).toEqual([['writer']]);
    expect(result).toMatchObject({ name: 'my-writer', updated: true });
    expect(lockedSkills(brainDir)['my-writer'].contentHash).toBe('sha256:writer-2');
  }));

test('a brain skill update whose new version cannot be recorded keeps the new files, leaves the lock as it found it and says which skill will be offered the update again', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const rig = await reimportRig(upstream, brainDir);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    upstream[0] = writerV2();
    const lockPath = skillsLockPath(brainDir);
    const unreadable = '{ "skills": ';
    const store = {
      ...rig.store,
      provenance: {
        ...rig.store.provenance,
        storedSkill: async (folder: string) => {
          const stored = await rig.store.provenance.storedSkill(folder);
          writeFileSync(lockPath, unreadable);
          return stored;
        },
      },
    };

    const result = await reimportStudioSkill(store, { scope: 'project', name: 'writer' });

    expect({
      result,
      lock: readFileSync(lockPath, 'utf-8'),
      added: await rig.read('.agents/skills/writer/references/new.md'),
    }).toMatchObject({
      result: {
        name: 'writer',
        updated: true,
        warnings: [
          {
            code: 'skill_update_not_recorded',
            detail: expect.stringMatching(
              /^writer was updated, but its new version could not be recorded \(.*its contents are not a skills lock this server understands\), so it will keep offering this update\./,
            ),
          },
        ],
      },
      lock: unreadable,
      added: 'new\n',
    });
  }));

type BaselineOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'too-large' | 'storage-failed' };

function recordingBaselines(
  read: (path: string) => Promise<string>,
  reimport: BaselineOutcome,
  imported: BaselineOutcome = { ok: true },
) {
  const requests: (SkillBaselineRequest & { readonly skillMd: string })[] = [];
  const recordBaseline: NonNullable<StudioSkillStore['recordBaseline']> = async (request) => {
    requests.push({ ...request, skillMd: await read(`${request.folder}/SKILL.md`) });
    const [outcome, baselineRef] =
      request.trigger === 'import' ? [imported, 'a.1'] : [reimport, 'a.2'];
    return outcome.ok ? { ok: true, baselineRef, recorded: true } : outcome;
  };
  return { requests, recordBaseline };
}

test('a brain skill update records the updated version as its revert baseline, in the lock record the update writes', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const rig = await reimportRig(upstream, brainDir);
    const baselines = recordingBaselines(rig.read, { ok: true });
    const store = { ...rig.store, recordBaseline: baselines.recordBaseline };
    await importStudioSkill(store, fetch, {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    upstream[0] = writerV2();

    const result = await reimportStudioSkill(store, { scope: 'project', name: 'writer' });

    expect(result).toMatchObject({ updated: true });
    expect(result).not.toHaveProperty('warnings');
    expect(baselines.requests).toEqual([
      expect.objectContaining({ name: 'writer', trigger: 'import' }),
      {
        name: 'writer',
        folder: '.agents/skills/writer',
        trigger: 'reimport',
        skillMd: expect.stringContaining('# Writer, revised'),
      },
    ]);
    expect(lockedSkills(brainDir).writer).toMatchObject({
      contentHash: 'sha256:writer-2',
      baselineRef: 'a.2',
    });
  }));

test("a bulk brain skill update records each updated skill's version as its revert baseline", () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1(), sourceSkill('reader')];
    const rig = await reimportRig(upstream, brainDir);
    const baselines = recordingBaselines(rig.read, { ok: true });
    const store = { ...rig.store, recordBaseline: baselines.recordBaseline };
    for (const skill of ['writer', 'reader'])
      await importStudioSkill(store, fetch, { scope: 'project', source: 'acme/tools', skill });
    upstream[0] = writerV2();

    const result = await reimportStudioSkillsBulk(store, {
      scope: 'project',
      names: ['writer', 'reader'],
    });

    expect(result).toMatchObject({ updated: 1, upToDate: 1, failed: 0 });
    expect(
      baselines.requests
        .filter((request) => request.trigger === 'reimport')
        .map(({ name, folder }) => ({ name, folder })),
    ).toEqual([{ name: 'writer', folder: '.agents/skills/writer' }]);
    expect(lockedSkills(brainDir).writer.baselineRef).toBe('a.2');
    expect(lockedSkills(brainDir).reader.baselineRef).toBe('a.1');
  }));

test('a project skill update whose version is not recorded still updates, keeps the earlier baseline and names a step that records it', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const rig = await reimportRig(upstream, brainDir);
    const store = {
      ...rig.store,
      recordBaseline: recordingBaselines(rig.read, { ok: false, reason: 'storage-failed' })
        .recordBaseline,
    };
    await importStudioSkill(store, fetch, {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    upstream[0] = writerV2();

    const result = await reimportStudioSkill(store, { scope: 'project', name: 'writer' });

    expect(result).toMatchObject({
      updated: true,
      warnings: [
        {
          code: 'skill_baseline_not_recorded',
          detail:
            'writer was updated, but its updated version was not recorded because version history could not be written, so a revert still restores the version recorded before this update. To record it, delete "writer" and import it again from acme/tools.',
        },
      ],
    });
    expect(await rig.read('.agents/skills/writer/references/new.md')).toBe('new\n');
    expect(lockedSkills(brainDir).writer).toMatchObject({
      contentHash: 'sha256:writer-2',
      baselineRef: 'a.1',
    });
  }));

test('a brain skill update whose version is not recorded names a private repository by its address alone, and fetched from the address it was imported from', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const rig = await reimportRig(upstream, brainDir);
    const store = {
      ...rig.store,
      recordBaseline: recordingBaselines(rig.read, { ok: false, reason: 'storage-failed' })
        .recordBaseline,
    };
    const imported = 'https://fixture:synthetic-secret@git.example.com/acme/tools.git';
    await importStudioSkill(store, fetch, { scope: 'project', source: imported, skill: 'writer' });
    upstream[0] = writerV2();

    const result = await reimportStudioSkill(store, { scope: 'project', name: 'writer' });

    expect(result.warnings).toEqual([
      {
        code: 'skill_baseline_not_recorded',
        detail: expect.stringMatching(
          / import it again from https:\/\/git\.example\.com\/acme\/tools\.git\.$/,
        ),
      },
    ]);
    expect(rig.updateSources).toEqual([imported]);
  }));

test('a brain skill update whose version is too large to record says updating again will not record it', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const rig = await reimportRig(upstream, brainDir);
    const store = {
      ...rig.store,
      recordBaseline: recordingBaselines(rig.read, { ok: false, reason: 'too-large' })
        .recordBaseline,
    };
    await importStudioSkill(store, fetch, {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    upstream[0] = writerV2();

    const result = await reimportStudioSkill(store, { scope: 'project', name: 'writer' });

    expect(result.warnings).toEqual([
      {
        code: 'skill_baseline_not_recorded',
        detail:
          'writer was updated, but its updated version was not recorded because it is larger than version history keeps, so a revert still restores the version recorded before this update. Updating it again will not record it.',
      },
    ]);
  }));

test('a project skill update whose version is not recorded, of a skill with no earlier recorded version, says it still cannot be reverted', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const rig = await reimportRig(upstream, brainDir);
    const store = {
      ...rig.store,
      recordBaseline: recordingBaselines(
        rig.read,
        { ok: false, reason: 'too-large' },
        { ok: false, reason: 'too-large' },
      ).recordBaseline,
    };
    await importStudioSkill(store, fetch, {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    upstream[0] = writerV2();

    const result = await reimportStudioSkill(store, { scope: 'project', name: 'writer' });

    expect(lockedSkills(brainDir).writer).not.toHaveProperty('baselineRef');
    expect(result).toMatchObject({
      updated: true,
      warnings: [
        {
          code: 'skill_baseline_not_recorded',
          detail:
            'writer was updated, but its updated version was not recorded because it is larger than version history keeps, so it still cannot be reverted. Updating it again will not record it.',
        },
      ],
    });
  }));

test('a brain skill update that records neither its version nor its lock record names the same step in both warnings, and that step records them', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const rig = await reimportRig(upstream, brainDir);
    const baselines = recordingBaselines(rig.read, { ok: false, reason: 'storage-failed' });
    const base = { ...rig.store, recordBaseline: baselines.recordBaseline };
    await importStudioSkill(base, fetch, {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    upstream[0] = writerV2();
    const lockPath = skillsLockPath(brainDir);
    const recorded = readFileSync(lockPath, 'utf-8');
    const store = {
      ...base,
      provenance: {
        ...base.provenance,
        storedSkill: async (folder: string) => {
          const stored = await base.provenance.storedSkill(folder);
          writeFileSync(lockPath, '{ "skills": ');
          return stored;
        },
      },
    };

    const result = await reimportStudioSkill(store, { scope: 'project', name: 'writer' });
    writeFileSync(lockPath, recorded);
    const again = await reimportStudioSkill(
      { ...base, recordBaseline: recordingBaselines(rig.read, { ok: true }).recordBaseline },
      { scope: 'project', name: 'writer' },
    );

    expect(result.warnings).toEqual([
      {
        code: 'skill_baseline_not_recorded',
        detail: expect.stringMatching(/ To record it, update it from its source again\.$/),
      },
      {
        code: 'skill_update_not_recorded',
        detail: expect.stringMatching(/To record it, update it from its source again\.$/),
      },
    ]);
    expect(again).toMatchObject({ updated: true });
    expect(again).not.toHaveProperty('warnings');
    expect(lockedSkills(brainDir).writer).toMatchObject({
      contentHash: 'sha256:writer-2',
      baselineRef: 'a.2',
    });
  }));

test('on the folder host a project skill update refuses only the runtime skills as built-in', () =>
  inBrain(async (brainDir) => {
    const upstream = [writerV1()];
    const acquisition = { ref: 'v1' };
    const rig = await reimportRig(upstream, brainDir, acquisition);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'acme/tools',
      skill: 'writer',
    });
    const skillMd = await rig.read('.agents/skills/writer/SKILL.md');
    await rig.fs.mv('/.agents/skills/writer', '/.agents/skills/open-knowledge-notes');
    await rig.fs.writeFile(
      '/.agents/skills/open-knowledge-notes/SKILL.md',
      skillMd.replace('name: writer', 'name: open-knowledge-notes'),
    );
    await rig.refresh();
    const lock = JSON.parse(readFileSync(skillsLockPath(brainDir), 'utf-8'));
    const { writer, ...others } = lock.skills;
    writeFileSync(
      skillsLockPath(brainDir),
      JSON.stringify({
        ...lock,
        skills: { ...others, 'open-knowledge-notes': { ...writer, skill: 'writer' } },
      }),
    );
    upstream[0] = writerV2();
    acquisition.ref = 'v2';
    const local: LocalSkillHost = {
      installableEditors: () => [],
      hubOffered: () => false,
      configuredTargets: () => [],
      installedSkills: () => {
        throw new Error('this test lists no skills');
      },
      diskSkillMd: () => undefined,
    };
    const store = { ...rig.store, local };
    const outcome = (name: string) =>
      reimportStudioSkill(store, { scope: 'project', name }).then(
        (result) => result.updated,
        (error: unknown) =>
          error instanceof BrainOperationError
            ? [error.problem.status, error.problem.title]
            : error,
      );

    const runtime = await outcome('openknowledge');
    const prefixed = await outcome('open-knowledge-notes');
    const bulk = await reimportStudioSkillsBulk(store, {
      scope: 'project',
      names: ['openknowledge', 'open-knowledge-notes'],
    });

    expect({
      runtime,
      prefixed,
      body: await rig.read('.agents/skills/open-knowledge-notes/SKILL.md'),
      bulk: bulk.results.map((row) => [row.requested, row.status, row.error]),
    }).toEqual({
      runtime: [
        400,
        "openknowledge is one of OpenKnowledge's own skills and does not update from a source, so nothing was changed.",
      ],
      prefixed: true,
      body: expect.stringContaining('# Writer, revised'),
      bulk: [
        [
          'openknowledge',
          'failed',
          "openknowledge is one of OpenKnowledge's own skills and does not update from a source, so nothing was changed.",
        ],
        ['open-knowledge-notes', 'up-to-date', undefined],
      ],
    });
  }));

function skillAt(dir: string, name: string, description: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${description}\n`,
  );
}

function gitSources(
  brainDir: string,
  layouts: Readonly<Record<string, (repo: string) => void>>,
): { readonly revise: (name: string, layout: (repo: string) => void) => void } {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  for (const key of Object.keys(process.env))
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  const repoOf = (name: string) => join(brainDir, 'repos', name);
  const commit = (repo: string, message: string) => {
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };
  const repos = Object.entries(layouts);
  for (const [index, [name, layout]] of repos.entries()) {
    const repo = repoOf(name);
    mkdirSync(repo, { recursive: true });
    layout(repo);
    execFileSync('git', ['init', '-q', repo]);
    commit(repo, 'first');
    vi.stubEnv(`GIT_CONFIG_KEY_${index}`, `url.${repo}.insteadOf`);
    vi.stubEnv(`GIT_CONFIG_VALUE_${index}`, `https://github.com/acme/${name}`);
  }
  vi.stubEnv('GIT_CONFIG_COUNT', String(repos.length));
  return {
    revise: (name, layout) => {
      layout(repoOf(name));
      commit(repoOf(name), 'revised');
    },
  };
}

const marketplaceMisses = (async (input: RequestInfo | URL) =>
  new Response(`no route ${String(input)}`, { status: 404 })) as typeof fetch;

async function realSourcesRig(brainDir: string, fetchImpl: typeof fetch = marketplaceMisses) {
  const rig = await reimportRig([], brainDir);
  const store = {
    ...rig.store,
    localImports: {
      ...rig.store.localImports,
      sources: createLocalSkillSources(fetchImpl, fetchImpl),
    },
  };
  return { ...rig, store };
}

test('a skill imported from the root of a git source updates under the name its import recorded, as the Node route finds it', () =>
  inBrain(async (brainDir) => {
    const repos = gitSources(brainDir, { top: (repo) => skillAt(repo, 'writer', 'Root.') });
    const rig = await realSourcesRig(brainDir);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'https://github.com/acme/top',
      skill: 'writer',
    });
    const recordedUpstream = lockedSkills(brainDir).writer.skill;
    repos.revise('top', (repo) => skillAt(repo, 'writer', 'Root, revised.'));

    const result = await reimportStudioSkill(rig.store, { scope: 'project', name: 'writer' });

    expect({
      recordedUnderAnotherName:
        typeof recordedUpstream === 'string' && recordedUpstream !== 'writer',
      updated: result.updated,
      skillMd: await rig.read('.agents/skills/writer/SKILL.md'),
    }).toEqual({
      recordedUnderAnotherName: true,
      updated: true,
      skillMd: expect.stringContaining('# Root, revised.'),
    });
  }));

test('a bulk update rewrites each skill from the folder its own lock entry records', () =>
  inBrain(async (brainDir) => {
    const both = (a: string, b: string) => (repo: string) => {
      skillAt(join(repo, 'a', 'writer'), 'writer', a);
      skillAt(join(repo, 'b', 'writer'), 'writer', b);
    };
    const repos = gitSources(brainDir, { pair: both('A.', 'B.') });
    const rig = await realSourcesRig(brainDir);
    await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
      scope: 'project',
      source: 'https://github.com/acme/pair',
      skill: 'writer',
    });
    await rig.fs.mkdir('/.agents/skills/writer-b', { recursive: true });
    await rig.fs.writeFile(
      '/.agents/skills/writer-b/SKILL.md',
      '---\nname: writer-b\ndescription: B.\n---\n\n# B.\n',
    );
    await rig.refresh();
    const lock = JSON.parse(readFileSync(skillsLockPath(brainDir), 'utf-8'));
    writeFileSync(
      skillsLockPath(brainDir),
      JSON.stringify({
        ...lock,
        skills: {
          ...lock.skills,
          'writer-b': { ...lock.skills.writer, skill: 'writer', subpath: 'b/writer' },
        },
      }),
    );
    repos.revise('pair', both('A, revised.', 'B, revised.'));

    const result = await reimportStudioSkillsBulk(rig.store, {
      scope: 'project',
      names: ['writer', 'writer-b'],
    });

    expect({
      rows: result.results.map((row) => [row.requested, row.status]),
      writer: await rig.read('.agents/skills/writer/SKILL.md'),
      writerB: await rig.read('.agents/skills/writer-b/SKILL.md'),
      folders: [lockedSkills(brainDir).writer.subpath, lockedSkills(brainDir)['writer-b'].subpath],
    }).toEqual({
      rows: [
        ['writer', 'updated'],
        ['writer-b', 'updated'],
      ],
      writer: expect.stringContaining('# A, revised.'),
      writerB: expect.stringContaining('# B, revised.'),
      folders: ['a/writer', 'b/writer'],
    });
  }));

function website(skills: ReadonlyMap<string, string>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const missing = new Response('missing', { status: 404 });
    if (url.origin !== 'https://docs.example.com') return missing;
    if (url.pathname === '/.well-known/agent-skills/index.json')
      return Response.json({
        skills: [...skills.keys()].map((name) => ({ name, files: ['SKILL.md'] })),
      });
    const [, name = ''] =
      /^\/\.well-known\/agent-skills\/([^/]+)\/SKILL\.md$/.exec(url.pathname) ?? [];
    const description = skills.get(name);
    return description === undefined
      ? missing
      : new Response(`---\nname: ${name}\ndescription: ${description}\n---\n\n# ${description}\n`);
  }) as typeof fetch;
}

test('a bulk update from a website reads each skill from the site under its own name', () =>
  inBrain(async (brainDir) => {
    const site = new Map([
      ['alpha', 'Alpha.'],
      ['beta', 'Beta.'],
    ]);
    const rig = await realSourcesRig(brainDir, website(site));
    for (const skill of ['alpha', 'beta'])
      await importStudioSkill(rig.store, publicSkillFetchTransports(fetch), {
        scope: 'project',
        source: 'docs.example.com',
        skill,
      });
    site.set('alpha', 'Alpha, revised.');
    site.delete('beta');

    const result = await reimportStudioSkillsBulk(rig.store, {
      scope: 'project',
      names: ['alpha', 'beta'],
    });

    expect({
      rows: result.results.map((row) => [row.requested, row.status]),
      alpha: await rig.read('.agents/skills/alpha/SKILL.md'),
      beta: await rig.read('.agents/skills/beta/SKILL.md'),
    }).toEqual({
      rows: [
        ['alpha', 'updated'],
        ['beta', 'not-found'],
      ],
      alpha: expect.stringContaining('# Alpha, revised.'),
      beta: expect.stringContaining('# Beta.'),
    });
  }));

test('a create-only write to a skill file that already exists is refused and leaves it intact', async () => {
  const fs = new InMemoryFs();
  const bash = new Bash({ fs, cwd: '/' });
  const folder = '.agents/skills/pdf';
  await fs.mkdir(`/${folder}`, { recursive: true });
  await fs.writeFile(`/${folder}/SKILL.md`, '---\nname: pdf\ndescription: PDF.\n---\n');
  const source: ServedSkill = {
    name: 'pdf',
    path: folder,
    copies: [folder],
    servable: true,
    description: 'PDF.',
    frontmatter: { name: 'pdf', description: 'PDF.' },
    files: [],
  };
  let present: string[] = [`${folder}/SKILL.md`];
  const store: StudioSkillStore = {
    catalog: {
      listServedSkills: async () => [source],
      listServedSkillsWithRevision: async () => ({ skills: [source], revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
    paths: () => present,
    documents: noDocuments,
    exclusive: direct,
    run: async (command) => {
      const run = await bash.exec(command);
      present = fs.getAllPaths().map((path) => path.slice(1));
      return { kind: 'ran', run } as ExecCallOutcome;
    },
  };
  const create = (content: string) =>
    putStudioSkillFile(store, {
      scope: 'project',
      name: 'pdf',
      path: 'references/notes.md',
      content,
      createOnly: true,
    });

  await expect(create('# notes\n\nReal work.\n')).resolves.toMatchObject({ created: true });
  await expect(create('# notes\n')).rejects.toMatchObject({
    problem: { status: 409, type: 'urn:openknowledge:error:document-already-exists' },
  });
  expect(await fs.readFile(`/${folder}/references/notes.md`)).toBe('# notes\n\nReal work.\n');
});

test('a save without create-only still replaces an existing skill file', async () => {
  const { store, steps } = documentRig();

  await expect(
    putStudioSkillFile(store, {
      scope: 'project',
      name: 'pdf',
      path: 'references/a.md',
      content: '# A\n',
    }),
  ).resolves.toMatchObject({ created: false });
  expect(steps).toHaveLength(1);
});

describe('moving a brain skill to .agents', () => {
  function moveRig(
    source: { readonly path: string; readonly copies: readonly string[] },
    documents: Readonly<Record<string, string>>,
    run: StudioSkillStore['run'] = async () =>
      ({ kind: 'ran', run: { exitCode: 0 } }) as ExecCallOutcome,
    copies?: StudioSkillStore['copies'],
  ) {
    const skill: ServedSkill = {
      name: 'pdf',
      path: source.path,
      copies: [...source.copies],
      servable: true,
      description: 'PDF.',
      frontmatter: { name: 'pdf', description: 'PDF.' },
      files: [],
    };
    const paths = Object.keys(documents);
    const ran: { readonly command: string; readonly preconditions: unknown }[] = [];
    const store: StudioSkillStore = {
      catalog: {
        listServedSkills: async () => [skill],
        listServedSkillsWithRevision: async () => ({ skills: [skill], revision: undefined }),
        revision: async () => undefined,
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
      paths: () => paths,
      documentPaths: () => paths.map(storedDocumentPath),
      readStoredHead: async (name) => {
        const index = paths.indexOf(name);
        return index < 0
          ? { ok: false, reason: 'not-found' }
          : {
              ok: true,
              content: documents[paths[index]],
              version: { epoch: 'e1', seq: index + 1 },
            };
      },
      historyEntries: async () => 0,
      run: (command, summary, preconditions) => {
        ran.push({ command, preconditions });
        return run(command, summary, preconditions);
      },
      documents: noDocuments,
      exclusive: direct,
      links: {
        create: unexpected('link create'),
        remove: unexpected('link remove'),
        list: () => [],
        real: () => undefined,
        rename: unexpected('link rename'),
        repoint: unexpected('link repoint'),
      },
      ...(copies === undefined ? {} : { copies }),
    };
    const move = () =>
      installStudioSkill(store, { scope: 'project', name: 'pdf', source: 'agents' }).catch(
        (error: unknown) => error,
      );
    return { move, ran };
  }

  test('a move to .agents commits only while the moved files stay at the versions it read and .agents/skills/pdf stays empty', async () => {
    const { move, ran } = moveRig(
      { path: '.claude/skills/pdf', copies: ['.claude/skills/pdf'] },
      {
        '.claude/skills/pdf/SKILL.md': '# PDF\n',
        '.claude/skills/pdf/references/a.md': '# A\n',
      },
    );

    expect(await move()).toMatchObject({ sourceMovedTo: '.agents/skills/pdf' });

    expect(ran).toHaveLength(1);
    expect(ran[0].preconditions).toEqual({
      expectedHeads: [
        { name: '.claude/skills/pdf/SKILL.md', version: { epoch: 'e1', seq: 1 } },
        { name: '.claude/skills/pdf/references/a.md', version: { epoch: 'e1', seq: 2 } },
      ],
      expectedFolders: [
        { path: '.claude/skills/pdf', files: ['SKILL.md', 'references/a.md'] },
        { path: '.agents/skills/pdf', files: [] },
      ],
    });
  });

  const twin = {
    '.agents/skills/pdf/SKILL.md': '# PDF\n',
    '.agents/skills/pdf/references/a.md': '# A\n',
    '.claude/skills/pdf/SKILL.md': '# PDF\n',
    '.claude/skills/pdf/references/a.md': '# A\n',
  };
  const linkingTwin = {
    path: '.agents/skills/pdf',
    copies: ['.agents/skills/pdf', '.claude/skills/pdf'],
  };

  test('turning an identical copy into a link commits only while both folders stay at the versions it read', async () => {
    const { move, ran } = moveRig(linkingTwin, twin);

    expect(await move()).toMatchObject({ sourceMovedTo: null });

    expect(ran).toHaveLength(1);
    expect(ran[0].preconditions).toEqual({
      expectedHeads: [
        { name: '.agents/skills/pdf/SKILL.md', version: { epoch: 'e1', seq: 1 } },
        { name: '.agents/skills/pdf/references/a.md', version: { epoch: 'e1', seq: 2 } },
        { name: '.claude/skills/pdf/SKILL.md', version: { epoch: 'e1', seq: 3 } },
        { name: '.claude/skills/pdf/references/a.md', version: { epoch: 'e1', seq: 4 } },
      ],
      expectedFolders: [
        { path: '.agents/skills/pdf', files: ['SKILL.md', 'references/a.md'] },
        { path: '.claude/skills/pdf', files: ['SKILL.md', 'references/a.md'] },
      ],
    });
  });

  test.each([
    ['differs from', { ...twin, '.claude/skills/pdf/SKILL.md': '# PDF, edited\n' }],
    [
      'is missing a file of',
      {
        '.agents/skills/pdf/SKILL.md': '# PDF\n',
        '.agents/skills/pdf/references/a.md': '# A\n',
        '.claude/skills/pdf/SKILL.md': '# PDF\n',
      },
    ],
  ])(
    'a copy that %s the .agents folder when it is read is not turned into a link and says to try again',
    async (_, documents) => {
      const { move, ran } = moveRig(linkingTwin, documents);

      expect(await move()).toMatchObject({
        problem: {
          status: 409,
          type: 'urn:openknowledge:error:concurrent-operation',
          title: expect.stringContaining('changed while it was moving to .agents/skills'),
        },
      });
      expect(ran).toEqual([]);
    },
  );

  test('a copy turned into a link that cannot then be forgotten reports the committed change, not a failed move', async () => {
    const lost = new Error('copies store unavailable');
    const { move, ran } = moveRig(linkingTwin, twin, undefined, {
      record: async () => {},
      forget: () => Promise.reject(lost),
    });

    const failure = await move();

    expect(ran).toHaveLength(1);
    expect(failure).toBeInstanceOf(CommittedChangeError);
    expect(failure).toMatchObject({
      cause: lost,
      extensions: {
        committed: true,
        stoppedAt: 'copy-placement',
        deleted: ['.claude/skills/pdf'],
      },
    });
  });

  test('a move to .agents whose commit finds the skill changed says to try again, and other failures pass through', async () => {
    const moveWhenRunFails = (failure: Error) =>
      moveRig(
        { path: '.claude/skills/pdf', copies: ['.claude/skills/pdf'] },
        { '.claude/skills/pdf/SKILL.md': '# PDF\n' },
        () => Promise.reject(failure),
      ).move();

    expect(await moveWhenRunFails(new StaleStagedWriteError())).toMatchObject({
      problem: {
        status: 409,
        type: 'urn:openknowledge:error:concurrent-operation',
        title: expect.stringContaining('changed while it was moving to .agents/skills'),
      },
    });
    const other = new Error('disk full');
    expect(await moveWhenRunFails(other)).toBe(other);
  });
});
