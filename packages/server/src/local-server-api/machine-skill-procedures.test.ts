import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_FM_REGION_BYTES,
  OPENKNOWLEDGE_DIR,
  SKILL_MOVE_RETAINED_FILENAME,
} from '@inkeep/openknowledge-core';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { Bash, InMemoryFs } from 'just-bash/browser';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ExecCallOutcome } from '../bash/exec-call.ts';
import { refusalOf } from '../bash/refusals.ts';
import { BrainOperationError } from '../brain-operation-error.ts';
import { getLogger } from '../logger.ts';
import { createMachineSkillCatalog } from '../machine-skill-catalog.ts';
import { SkillMoveScopeFailure } from '../skill-operation-refusal.ts';
import type { SkillImportRecord } from '../skill-provenance.ts';
import type { ServedSkill } from '../skills-served/catalog.ts';
import { skillStoreRefusal } from '../skills-served/skill-store-refusals.ts';
import type { StudioSkillStoreFor } from '../skills-served/studio-store.ts';
import type { StudioSkillStore } from '../skills-served/studio-writes.ts';
import { createMachineSkillProcedures, divergenceAdvice } from './machine-skill-procedures.ts';
import type { SkillScopeMove } from './skills.ts';

const outcomes = vi.hoisted(() => [] as unknown[][]);
vi.mock('../skill-move-scope-outcome.ts', () => ({
  createSkillMoveScopeOutcomeRecorder:
    () =>
    (...args: unknown[]) =>
      outcomes.push(args),
}));

const ghostScan = vi.hoisted(() => ({ armed: false, finds: 0 }));
vi.mock('../machine-skill-operations.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../machine-skill-operations.ts')>();
  return {
    ...actual,
    createMachineSkillOperations: (
      shared: Parameters<typeof actual.createMachineSkillOperations>[0],
    ) => {
      const operations = actual.createMachineSkillOperations(shared);
      return {
        ...operations,
        find: (name: string, host?: string) => {
          ghostScan.finds += 1;
          return ghostScan.armed && ghostScan.finds > 1 ? undefined : operations.find(name, host);
        },
      };
    },
  };
});

const OLD_SKILL = '---\nname: alpha\ndescription: Before.\n---\n# Before\n';

let root: string;
let home: string;
let brainDir: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-machine-skill-procedures-')));
  home = join(root, 'home');
  brainDir = join(root, 'project');
  mkdirSync(brainDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function writeTree(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

function installAlpha(rootRel: string): string {
  const dir = join(home, rootRel, 'alpha');
  writeTree(dir, { 'SKILL.md': OLD_SKILL });
  return dir;
}

function identityProbe() {
  const opened: unknown[] = [];
  const { moveScope } = createMachineSkillProcedures({
    projectDir: brainDir,
    contentDir: brainDir,
    machineSkills: createMachineSkillCatalog(home),
    getPrincipal: () => ({
      id: 'local-pat',
      displayName: 'Pat',
      displayEmail: 'pat@example.test',
      source: 'git_config',
      createdAt: '2026-10-20T00:00:00.000Z',
    }),
    log: getLogger('machine-skill-procedures-test'),
    skillStores: (writer) => {
      opened.push(writer);
      throw new Error('the probe stops at the project store');
    },
  });
  if (moveScope === undefined) throw new Error('moveScope is served when skill stores are given');
  return { moveScope, opened };
}

function mover() {
  const opened: unknown[] = [];
  const { moveScope } = createMachineSkillProcedures({
    projectDir: brainDir,
    contentDir: brainDir,
    machineSkills: createMachineSkillCatalog(home),
    getPrincipal: () => null,
    log: getLogger('machine-skill-procedures-test'),
    skillStores: (writer) => {
      opened.push(writer);
      throw new Error('a refused move must not open the project store');
    },
  });
  if (moveScope === undefined) throw new Error('moveScope is served when skill stores are given');
  return { moveScope, opened };
}

function refusingStore(error: Error): StudioSkillStoreFor {
  return () =>
    new Proxy(
      {},
      {
        get(_target, property) {
          if (property === 'catalog') return { listServedSkills: async () => [] };
          if (property === 'paths') return () => [];
          if (property === 'then') return undefined;
          throw error;
        },
      },
    ) as ReturnType<StudioSkillStoreFor>;
}

function storeMover(skillStores: StudioSkillStoreFor, contentDir = brainDir) {
  const { moveScope } = createMachineSkillProcedures({
    projectDir: brainDir,
    contentDir,
    machineSkills: createMachineSkillCatalog(home),
    getPrincipal: () => null,
    log: getLogger('machine-skill-procedures-test'),
    skillStores,
  });
  if (moveScope === undefined) throw new Error('moveScope is served when skill stores are given');
  return moveScope;
}

function servedAlpha(path: string): ServedSkill {
  return {
    name: 'alpha',
    path,
    copies: [path],
    files: [],
    servable: true,
    description: 'Before.',
    frontmatter: { name: 'alpha', description: 'Before.' },
  };
}

function listingStore(skill: ServedSkill): StudioSkillStoreFor {
  return () =>
    new Proxy(
      {},
      {
        get(_target, property) {
          if (property === 'catalog') return { listServedSkills: async () => [skill] };
          if (property === 'paths') return () => [`${skill.path}/SKILL.md`];
          if (property === 'then') return undefined;
          throw new Error(`a refused move must not reach the project store's ${String(property)}`);
        },
      },
    ) as ReturnType<StudioSkillStoreFor>;
}

function namedStore(skills: readonly ServedSkill[], reached: string[]): StudioSkillStoreFor {
  return () =>
    new Proxy(
      {},
      {
        get(_target, property) {
          if (property === 'catalog')
            return {
              listServedSkills: async ({ name }: { readonly name?: string } = {}) =>
                skills.filter((skill) => name === undefined || skill.name === name),
            };
          if (property === 'paths') return () => skills.map((skill) => `${skill.path}/SKILL.md`);
          if (property === 'then') return undefined;
          reached.push(String(property));
          throw new Error(`the stub store stops at ${String(property)}`);
        },
      },
    ) as ReturnType<StudioSkillStoreFor>;
}

function readingStore(skill: ServedSkill, skillMd: string): StudioSkillStoreFor {
  const manifest = `${skill.path}/SKILL.md`;
  return () =>
    new Proxy(
      {},
      {
        get(_target, property) {
          if (property === 'catalog')
            return {
              listServedSkills: async () => [skill],
              readServedSkill: async (path: string) =>
                path === skill.path ? { files: [{ path: manifest, text: skillMd }] } : undefined,
              readServedSkillFile: async (path: string) =>
                path === manifest ? { text: skillMd } : undefined,
            };
          if (property === 'paths') return () => [manifest];
          if (property === 'then') return undefined;
          throw new Error(
            `a refused import must not reach the project store's ${String(property)}`,
          );
        },
      },
    ) as ReturnType<StudioSkillStoreFor>;
}

function copyingStore(imported: SkillImportRecord[]): StudioSkillStoreFor {
  const bash = new Bash({ fs: new InMemoryFs(), cwd: '/' });
  const unexpected = () => Promise.reject(new Error('the copy writes through the shell'));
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
    readStoredHead: unexpected,
    documents: {
      renameFolder: unexpected,
      renameFile: unexpected,
      deleteFolder: unexpected,
      deleteFile: unexpected,
      patchFrontmatter: unexpected,
      replaceMarkdown: unexpected,
    },
    exclusive: (write) => write(),
    run: async (command) => ({ kind: 'ran', run: await bash.exec(command) }) as ExecCallOutcome,
    provenance: {
      bundleHash: () => 'bundle-hash',
      importedByHash: () => undefined,
      imported: async (record) => {
        imported.push(record);
      },
      renamed: unexpected,
      recordedSource: () => {
        throw new Error('a copy never updates from a source');
      },
      storedSkill: unexpected,
      gitTracked: unexpected,
      reimported: unexpected,
    },
  };
  return () => store;
}

function removalFailingStore(
  skill: ServedSkill,
  skillMd: string,
  deleteFolder: () => Promise<unknown> = () =>
    Promise.reject(new Error('Injected removal failure')),
): StudioSkillStoreFor {
  const manifest = `${skill.path}/SKILL.md`;
  return () =>
    new Proxy(
      {},
      {
        get(_target, property) {
          if (property === 'catalog')
            return {
              listServedSkills: async () => [skill],
              readServedSkill: async (path: string) =>
                path === skill.path ? { files: [{ path: manifest, text: skillMd }] } : undefined,
              readServedSkillFile: async (path: string) =>
                path === manifest ? { text: skillMd } : undefined,
            };
          if (property === 'paths') return () => [manifest];
          if (property === 'exclusive') return (write: () => Promise<unknown>) => write();
          if (property === 'documents') return { deleteFolder };
          if (property === 'then' || property === 'links' || property === 'copies')
            return undefined;
          throw new Error(`the removal-failing store stops at ${String(property)}`);
        },
      },
    ) as ReturnType<StudioSkillStoreFor>;
}

function retentionLedgerPath(): string {
  return join(home, OPENKNOWLEDGE_DIR, 'local', SKILL_MOVE_RETAINED_FILENAME);
}

async function moveFailureOf(run: () => Promise<unknown>): Promise<SkillMoveScopeFailure> {
  try {
    await run();
  } catch (error) {
    if (error instanceof SkillMoveScopeFailure) return error;
    throw error;
  }
  throw new Error('expected a move failure');
}

test('a brain store with no folder on this computer lists no detected skills at all', async () => {
  const { detected } = createMachineSkillProcedures({
    projectDir: brainDir,
    contentDir: brainDir,
    machineSkills: createMachineSkillCatalog(home),
    getPrincipal: () => null,
    log: getLogger('machine-skill-procedures-test'),
    skillStores: () => ({ catalog: {} }) as ReturnType<StudioSkillStoreFor>,
  });
  expect([typeof detected, await detected?.()]).toEqual(['function', undefined]);
});

describe('moving a skill between scopes on the machine', () => {
  test('is not served without the brain skill stores', () => {
    const { moveScope } = createMachineSkillProcedures({
      projectDir: brainDir,
      contentDir: brainDir,
      machineSkills: createMachineSkillCatalog(home),
      getPrincipal: () => null,
      log: getLogger('machine-skill-procedures-test'),
    });
    expect(moveScope).toBeUndefined();
  });

  test('a machine skill that vanishes between the two scans is refused as not found', async () => {
    installAlpha('.claude/skills');
    const moveScope = storeMover(
      refusingStore(new Error('the ghost skill must not reach the project store')),
    );
    ghostScan.armed = true;
    ghostScan.finds = 0;

    try {
      const failure = await moveFailureOf(() =>
        moveScope({ name: 'alpha', fromScope: 'global', toScope: 'project' }, undefined),
      );
      expect([failure.status, failure.data.reason, failure.data.moveState]).toEqual([
        404,
        'not_found',
        'nothing_written',
      ]);
      expect(failure.data.detail).toContain('Could not read the source skill');
    } finally {
      ghostScan.armed = false;
    }
  });

  test('a copy into the brain is not recorded as an import of the global skill', async () => {
    installAlpha('.claude/skills');
    const imported: SkillImportRecord[] = [];

    const failure = await moveFailureOf(() =>
      storeMover(copyingStore(imported))(
        { name: 'alpha', fromScope: 'global', toScope: 'project' },
        undefined,
      ),
    );

    expect(failure.data.moveState).toBe('partially_applied');
    expect(failure.data.detail).toContain('could not be read back');
    expect(imported).toEqual([]);
  });

  test('a request-class refusal from the destination answers a request-class status and reason', async () => {
    installAlpha('.claude/skills');
    const moveScope = storeMover(
      refusingStore(
        new BrainOperationError({
          status: 413,
          type: 'urn:openknowledge:error:payload-too-large',
          title: 'The skill is too large to import.',
        }),
      ),
    );

    const failure = await moveFailureOf(() =>
      moveScope({ name: 'alpha', fromScope: 'global', toScope: 'project' }, undefined),
    );

    expect([failure.status, failure.data.reason, failure.data.moveState]).toEqual([
      400,
      'invalid_request',
      'nothing_written',
    ]);
    expect(failure.data.detail).toContain('The skill is too large to import.');
  });

  test.each([
    ['a name that differs from one in the brain only by case', 'case-clash', 'NAME_COLLISION'],
    ['a page held by other work', 'document-busy', 'CONCURRENT_OPERATION'],
  ] as const)(
    'a destination refusing %s names its own error, not an overwrite conflict',
    async (_case, reason, code) => {
      installAlpha('.claude/skills');
      const moveScope = storeMover(
        refusingStore(skillStoreRefusal(refusalOf(reason, 'write', '.agents/skills/alpha'))),
      );

      const failure = await moveFailureOf(() =>
        moveScope({ name: 'alpha', fromScope: 'global', toScope: 'project' }, undefined),
      );

      expect([failure.status, failure.data.code, failure.data.moveState]).toEqual([
        409,
        code,
        'nothing_written',
      ]);
    },
  );

  test('every recorded outcome carries the request id', async () => {
    outcomes.length = 0;
    const { moveScope } = mover();

    await moveFailureOf(() =>
      moveScope({ name: 'alpha', fromScope: 'global', toScope: 'global' }, 'req-1'),
    );
    await moveFailureOf(() =>
      moveScope({ name: 'alpha', fromScope: 'global', toScope: 'project' }, 'req-2'),
    );

    expect(outcomes.map((call) => (call[3] as { requestId?: string }).requestId)).toEqual([
      'req-1',
      'req-2',
    ]);
  });

  test('writes as the local person, or as the named agent on their behalf under its own name, and records that writer', async () => {
    installAlpha('.claude/skills');
    const { moveScope, opened } = identityProbe();

    const byPerson = await moveFailureOf(() =>
      moveScope({ name: 'alpha', fromScope: 'global', toScope: 'project' }, undefined),
    );
    const byAgent = await moveFailureOf(() =>
      moveScope(
        {
          name: 'alpha',
          fromScope: 'global',
          toScope: 'project',
          agentId: 'mover-1',
          agentName: 'Mover',
          requestWriter: { connectionType: 'cli', sessionId: 'mover-1', sessionName: 'Mover' },
        },
        undefined,
      ),
    );

    expect(opened).toEqual([
      {
        id: 'local-pat',
        session: expect.any(String),
        displayName: 'Pat',
        refusalHandler: 'local-api',
        writer: {
          principalId: 'local-pat',
          clientId: null,
          connectionType: null,
          sessionId: null,
          sessionName: null,
        },
      },
      {
        id: 'agent-mover-1',
        session: 'mover-1',
        onBehalfOf: 'local-pat',
        displayName: 'Mover',
        refusalHandler: 'local-api',
        writer: {
          principalId: 'local-pat',
          clientId: null,
          connectionType: 'cli',
          sessionId: 'mover-1',
          sessionName: 'Mover',
        },
      },
    ]);
    for (const failure of [byPerson, byAgent]) {
      expect(failure.status).toBe(500);
      expect(failure.data).toMatchObject({ moveState: 'nothing_written' });
    }
  });

  const refusals: [string, SkillScopeMove, Record<string, string>, string][] = [
    [
      'the same scope on both sides',
      { name: 'alpha', fromScope: 'global', toScope: 'global' },
      { reason: 'invalid_request' },
      'Source and destination scope are the same.',
    ],
    [
      'an invalid skill name',
      { name: 'Not Valid', fromScope: 'global', toScope: 'project' },
      { reason: 'invalid_request' },
      'Invalid skill name: lowercase letters, digits, and hyphens only (≤64 chars; no slashes, dots, spaces, or uppercase).',
    ],
    [
      'an invalid destination name',
      { name: 'alpha', toName: '../alpha', fromScope: 'global', toScope: 'project' },
      { reason: 'invalid_request' },
      'Invalid skill name: lowercase letters, digits, and hyphens only (≤64 chars; no slashes, dots, spaces, or uppercase).',
    ],
    [
      'a built-in skill',
      { name: 'openknowledge', fromScope: 'project', toScope: 'global' },
      { reason: 'invalid_request', detail: 'BUILTIN_SCOPE_FIXED' },
      '"openknowledge" is a built-in skill and always lives at its own scope.',
    ],
    [
      'a name reserved for OpenKnowledge',
      { name: 'open-knowledge-notes', fromScope: 'global', toScope: 'project' },
      { reason: 'reserved_name' },
      "open-knowledge-notes is reserved for OpenKnowledge's own skills.",
    ],
    [
      'a summary that is not a string',
      {
        name: 'alpha',
        fromScope: 'global',
        toScope: 'project',
        summary: 42,
      } as unknown as SkillScopeMove,
      { reason: 'invalid_request' },
      'Summary must be a string.',
    ],
  ];

  test.each(refusals)('refuses %s before writing anything', async (_case, input, data, message) => {
    const dir = installAlpha('.claude/skills');
    const { moveScope, opened } = mover();

    const failure = await moveFailureOf(() => moveScope(input, undefined));

    expect(failure.status).toBe(400);
    expect(failure.message).toBe(message);
    expect(failure.data).toMatchObject({
      ...data,
      moveState: 'nothing_written',
      droppedLocations: [],
    });
    expect(opened).toEqual([]);
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(OLD_SKILL);
    expect(existsSync(join(brainDir, '.agents'))).toBe(false);
  });
});

describe('advice after a removal refused for differing copies', () => {
  test('names each cause and the step that clears it, for several editors and an unnamed folder', () => {
    expect(
      divergenceAdvice('alpha', 'global', 'project', {
        differing: ['claude'],
        unverified: ['cursor', 'another skill folder', 'codex'],
      }),
    ).toBe(
      'The original was not removed because the copy for claude differs from the version that was copied, and another skill folder, the codex skill folder and the cursor skill folder are named "alpha" but could not be verified as a copy of it. "alpha" is unchanged in global scope, so nothing was lost. To finish the move, make the copy for claude match the copy in project scope, and make each of another skill folder, the codex skill folder and the cursor skill folder readable if it holds a copy of "alpha", or move it aside if it does not; then remove the copy in project scope and move the skill again.',
    );
  });

  test('says nothing about unverified folders when only a copy differs', () => {
    expect(
      divergenceAdvice('alpha', 'project', 'global', {
        differing: ['agents', 'claude'],
        unverified: [],
      }),
    ).toBe(
      'The original was not removed because the copies for agents and claude differ from the version that was copied. "alpha" is unchanged in project scope, so nothing was lost. To finish the move, make the copies for agents and claude match the copy in global scope; then remove the copy in global scope and move the skill again.',
    );
  });
});

describe('refusals before a move writes anything', () => {
  test('a built-in destination name is refused by naming the destination', async () => {
    const { moveScope, opened } = mover();

    const failure = await moveFailureOf(() =>
      moveScope(
        { name: 'alpha', toName: 'openknowledge', fromScope: 'global', toScope: 'project' },
        undefined,
      ),
    );

    expect([
      failure.status,
      failure.data.reason,
      failure.data.moveState,
      failure.data.detail,
    ]).toEqual([400, 'invalid_request', 'nothing_written', 'BUILTIN_SCOPE_FIXED']);
    expect(failure.message).toBe(
      '"openknowledge" is a built-in skill name and cannot be used as a destination name.',
    );
    expect(opened).toEqual([]);
  });

  test('a move to a machine with no agent folder lands the skill in ~/.agents/skills', async () => {
    mkdirSync(home);
    const moveScope = storeMover(
      removalFailingStore(servedAlpha('.agents/skills/alpha'), OLD_SKILL, () => Promise.resolve()),
    );

    await moveScope({ name: 'alpha', fromScope: 'project', toScope: 'global' }, undefined);

    expect(readFileSync(join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf-8')).toBe(
      OLD_SKILL,
    );
    expect(readdirSync(home).filter((entry) => entry !== OPENKNOWLEDGE_DIR)).toEqual(['.agents']);
  });

  test('a brain skill linked from .claude moves to the machine into ~/.agents/skills only', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    const linked: ServedSkill = {
      ...servedAlpha('.agents/skills/alpha'),
      copies: ['.agents/skills/alpha', '.claude/skills/alpha'],
    };
    const moveScope = storeMover(removalFailingStore(linked, OLD_SKILL, () => Promise.resolve()));

    const moved = await moveScope(
      { name: 'alpha', fromScope: 'project', toScope: 'global' },
      undefined,
    );

    expect({
      landed: readFileSync(join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf-8'),
      claude: readdirSync(join(home, '.claude')),
      top: readdirSync(home)
        .filter((entry) => entry !== OPENKNOWLEDGE_DIR)
        .sort(),
      droppedLocations: moved.droppedLocations,
    }).toEqual({
      landed: OLD_SKILL,
      claude: [],
      top: ['.agents', '.claude'],
      droppedLocations: ['claude'],
    });
  });

  test('a project skill in the folder the machine also reads is the same storage, not a collision', async () => {
    const dir = installAlpha('.agents/skills');

    const failure = await moveFailureOf(() =>
      storeMover(listingStore(servedAlpha('.agents/skills/alpha')), home)(
        { name: 'alpha', fromScope: 'project', toScope: 'global' },
        undefined,
      ),
    );

    expect([
      failure.status,
      failure.data.reason,
      failure.data.moveState,
      failure.data.detail,
    ]).toEqual([400, 'invalid_request', 'nothing_written', 'SAME_STORAGE']);
    expect(failure.message).toBe('The source and destination resolve to the same skill directory.');
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(OLD_SKILL);
  });

  test('a project folder linked to the global skill is the same storage, not a collision', async () => {
    const dir = installAlpha('.claude/skills');
    const link = join(brainDir, '.agents', 'skills', 'alpha');
    mkdirSync(join(link, '..'), { recursive: true });
    symlinkSync(dir, link, 'dir');

    const failure = await moveFailureOf(() =>
      storeMover(listingStore(servedAlpha('.agents/skills/alpha')))(
        { name: 'alpha', fromScope: 'global', toScope: 'project' },
        undefined,
      ),
    );

    expect([
      failure.status,
      failure.data.reason,
      failure.data.moveState,
      failure.data.detail,
    ]).toEqual([400, 'invalid_request', 'nothing_written', 'SAME_STORAGE']);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(OLD_SKILL);
  });
});

describe('a step that refuses inside a move', () => {
  test("a machine import that refuses the bundle answers the move's title without the step's code", async () => {
    mkdirSync(join(home, '.agents'), { recursive: true });

    const failure = await moveFailureOf(() =>
      storeMover(
        readingStore(servedAlpha('.claude/skills/alpha'), '---\nname: alpha\n---\n# Alpha\n'),
      )({ name: 'alpha', fromScope: 'project', toScope: 'global' }, undefined),
    );

    expect([failure.status, failure.data.reason, failure.data.moveState]).toEqual([
      400,
      'invalid_request',
      'nothing_written',
    ]);
    expect(failure.message).toBe('Failed to move skill across scopes.');
    expect(failure.data.detail).toContain('Invalid skill bundle.');
    expect(failure.data.detail).not.toContain('description_missing');
    expect(existsSync(join(home, '.agents', 'skills', 'alpha'))).toBe(false);
  });
});

describe('a global copy kept because its brain original could not be removed', () => {
  const request = { name: 'alpha', fromScope: 'project', toScope: 'global' } as const;

  test('is recorded, so a retry is refused as that retained copy, not as a name collision', async () => {
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
    const moveScope = storeMover(
      removalFailingStore(servedAlpha('.claude/skills/alpha'), OLD_SKILL),
    );

    const failed = await moveFailureOf(() => moveScope(request, undefined));
    expect([failed.status, failed.data.moveState, failed.data.sourceState]).toEqual([
      500,
      'destination_retained',
      'intact',
    ]);
    expect(JSON.parse(readFileSync(retentionLedgerPath(), 'utf8')).retained).toEqual({
      'global:alpha': {
        retainedAt: expect.any(String),
        from: 'project:alpha',
        to: 'global:alpha',
        sourceState: 'intact',
        reason: 'storage_error',
        retainedContentHash: parseSkillDir(join(home, '.agents', 'skills', 'alpha'))?.contentHash,
      },
    });

    const retried = await moveFailureOf(() => moveScope(request, undefined));
    expect([retried.status, retried.data.moveState, retried.data.sourceState]).toEqual([
      409,
      'destination_retained_blocking',
      'intact',
    ]);
    expect(retried.data.detail).toContain('.agents/skills/alpha is a copy this server retained');
    expect(retried.data.detail).toContain('redundant duplicate');
  });

  test('says when the retention cannot be recorded, so a retry will not recognise the copy', async () => {
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(home, OPENKNOWLEDGE_DIR, 'local'), { recursive: true });
    writeFileSync(retentionLedgerPath(), '{"schema":1,"retained":{"global:');

    const failed = await moveFailureOf(() =>
      storeMover(removalFailingStore(servedAlpha('.claude/skills/alpha'), OLD_SKILL))(
        request,
        undefined,
      ),
    );

    expect([failed.status, failed.data.moveState]).toEqual([500, 'destination_retained']);
    expect(failed.data.detail).toContain(
      'This server could not record the retention, so a retry will not recognise .agents/skills/alpha as a copy it retained',
    );
    expect(readFileSync(retentionLedgerPath(), 'utf8')).toBe('{"schema":1,"retained":{"global:');
  });
});

describe('a destination folder the machine cannot resolve', () => {
  test('stops the move as a storage error before anything is written', async () => {
    mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
    const loop = join(home, '.agents', 'skills', 'alpha');
    symlinkSync(loop, loop);

    const failure = await moveFailureOf(() =>
      storeMover(readingStore(servedAlpha('.agents/skills/alpha'), OLD_SKILL))(
        { name: 'alpha', fromScope: 'project', toScope: 'global' },
        undefined,
      ),
    );

    expect([failure.status, failure.data.reason, failure.data.moveState]).toEqual([
      500,
      'storage_error',
      'nothing_written',
    ]);
    expect(failure.message).toBe('Failed to move skill across scopes; nothing was written.');
    expect(lstatSync(loop).isSymbolicLink()).toBe(true);
  });
});

describe('renaming a skill while moving it', () => {
  test('a SKILL.md whose frontmatter cannot take the new name is refused before anything is written', async () => {
    mkdirSync(join(home, '.agents'), { recursive: true });
    const skillMd = `---\nname: alpha\ndescription: ${'x'.repeat(MAX_FM_REGION_BYTES)}\n---\n# Alpha\n`;

    const failure = await moveFailureOf(() =>
      storeMover(readingStore(servedAlpha('.claude/skills/alpha'), skillMd))(
        { name: 'alpha', toName: 'beta', fromScope: 'project', toScope: 'global' },
        undefined,
      ),
    );

    expect([failure.status, failure.data.reason, failure.data.moveState]).toEqual([
      400,
      'invalid_request',
      'nothing_written',
    ]);
    expect(failure.message).toBe(
      'The frontmatter of alpha could not take the new name, so nothing was moved.',
    );
    expect(failure.data.detail).toContain('Renaming it to "beta" failed: region_too_large');
    expect(failure.data.detail).toContain(`> ${MAX_FM_REGION_BYTES} bytes`);
    expect(failure.data.detail).toContain('"alpha" is still in project scope.');
    expect(existsSync(join(home, '.agents', 'skills', 'beta'))).toBe(false);
  });

  test('a new name another skill holds at the destination is refused by naming it', async () => {
    const dir = installAlpha('.claude/skills');
    const reached: string[] = [];

    const failure = await moveFailureOf(() =>
      storeMover(namedStore([{ ...servedAlpha('.agents/skills/beta'), name: 'beta' }], reached))(
        { name: 'alpha', toName: 'beta', fromScope: 'global', toScope: 'project' },
        undefined,
      ),
    );

    expect([failure.status, failure.data.reason, failure.data.moveState]).toEqual([
      409,
      'already_exists',
      'nothing_written',
    ]);
    expect(failure.message).toBe('A brain skill named "beta" already exists.');
    expect(reached).toEqual([]);
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(OLD_SKILL);
  });

  test('a skill holding only the old name at the destination does not stop the move under a new name', async () => {
    const dir = installAlpha('.claude/skills');
    const reached: string[] = [];

    const failure = await moveFailureOf(() =>
      storeMover(namedStore([servedAlpha('.agents/skills/alpha')], reached))(
        { name: 'alpha', toName: 'beta', fromScope: 'global', toScope: 'project' },
        undefined,
      ),
    );

    expect(failure.status).not.toBe(409);
    expect(reached).toEqual(['provenance']);
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(OLD_SKILL);
  });
});
