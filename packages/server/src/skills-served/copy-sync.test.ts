import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { skillFileDigest } from '@inkeep/openknowledge-core';
import { Bash, InMemoryFs } from 'just-bash/browser';
import { expect, test, vi } from 'vitest';
import type { ExecCallOutcome } from '../bash/exec-call.ts';
import type { RefusalCode } from '../bash/refusals.ts';
import { refusalOf } from '../bash/refusals.ts';
import { assertBrainMutationAuthority, withBrainActionScope } from '../brain-action-authority.ts';
import { splitDocFilename } from '../doc-extensions.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { parseDocId } from '../storage/doc-id.ts';
import type { CatalogSnapshotEntry, DocName, SkillCopyPlacement } from '../storage/providers.ts';
import { StaleStagedWriteError } from '../storage/providers.ts';
import { createSkillCopySync } from './copy-sync.ts';

const skillMd = (text: string, name = 'pdf') =>
  `---\nname: ${name}\ndescription: PDF.\n---\n${text}\n`;

async function folderHash(files: Record<string, string>): Promise<string> {
  const digests: string[] = [];
  for (const [path, text] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    digests.push(`${path}\n${await skillFileDigest(text)}\n`);
  return skillFileDigest(digests.join(''));
}

async function setup(
  input: Record<string, string>,
  initialRows: readonly SkillCopyPlacement[] = [],
  execute?: (
    command: string,
    bash: Bash,
    expectedHeads: readonly { readonly name: DocName }[],
  ) => Promise<ExecCallOutcome>,
  onRead?: (name: DocName) => void,
  guardWrites = false,
  assetInput: Record<string, Uint8Array> = {},
  conversion?: { done: boolean; finished: number },
) {
  const guard = () => {
    if (guardWrites) assertBrainMutationAuthority(undefined);
  };
  const fs = new InMemoryFs();
  const bash = new Bash({ fs, cwd: '/' });
  const paths = new Set(Object.keys(input));
  for (const [path, text] of Object.entries(input)) {
    await fs.mkdir(`/${posix.dirname(path)}`, { recursive: true });
    await fs.writeFile(`/${path}`, text);
  }
  const assets = new Map(Object.entries(assetInput));
  for (const [path, bytes] of assets) {
    await fs.mkdir(`/${posix.dirname(path)}`, { recursive: true });
    await fs.writeFile(`/${path}`, bytes);
  }
  let catalogChanged: (() => void) | undefined;
  const rows = new Map(initialRows.map((row) => [row.copyPath, row]));
  let appended: (() => void) | undefined;
  const snapshot = (): CatalogSnapshotEntry[] =>
    [...paths].map((path) => {
      const { name, suffix } = splitDocFilename(path);
      return { id: parseDocId(path), name, suffix, canonicalPath: path };
    });
  const names = () => new Map(snapshot().map((row) => [row.name, row.canonicalPath]));
  const open = () =>
    createSkillCopySync({
      catalogSnapshot: snapshot,
      folderGraph: () =>
        [...assets].map(([path, bytes]) => ({
          path: posix.dirname(path),
          docs: [],
          childFolders: [],
          assets: [
            {
              path,
              ext: posix.extname(path),
              byteLength: bytes.byteLength,
              updatedAt: 0,
              contentModifiedAt: 0,
              sha256: createHash('sha256').update(bytes).digest('hex'),
            },
          ],
        })),
      nameForId: () => '.agents/skills/pdf/SKILL' as DocName,
      readStoredHead: async (name) => {
        onRead?.(name);
        const path = names().get(name);
        if (!path) return { ok: false, reason: 'not-found' };
        return {
          ok: true,
          content: await fs.readFile(`/${path}`),
          version: { epoch: 'test', seq: 1 },
        };
      },
      onAppended: (listener) => {
        appended = () => listener(parseDocId('.agents/skills/pdf/SKILL.md'));
        return () => {
          appended = undefined;
        };
      },
      onCatalogChange: (listener) => {
        catalogChanged = listener;
        return () => {
          catalogChanged = undefined;
        };
      },
      placements: {
        list: async () => [...rows.values()],
        record: async (recorded) => {
          guard();
          for (const row of recorded) rows.set(row.copyPath, row);
        },
        forget: async (_name, copyPaths) => {
          guard();
          for (const path of copyPaths ?? [...rows.keys()]) rows.delete(path);
        },
        ...(conversion === undefined
          ? {}
          : {
              converted: async () => conversion.done,
              finishConversion: async () => {
                guard();
                rows.clear();
                conversion.done = true;
                conversion.finished += 1;
              },
            }),
      },
      run: async (command, _summary, expectedHeads) => {
        guard();
        return execute
          ? execute(command, bash, expectedHeads)
          : bash.exec(command).then((run) => ({ kind: 'ran', run }) as ExecCallOutcome);
      },
    });
  let sync = open();
  const read = (path: string) => fs.readFile(`/${path}`);
  const write = async (path: string, text: string) => {
    await fs.mkdir(`/${posix.dirname(path)}`, { recursive: true });
    await fs.writeFile(`/${path}`, text);
    paths.add(path);
    appended?.();
  };
  const writeAsset = async (path: string, bytes: Uint8Array) => {
    assets.set(path, bytes);
    await fs.writeFile(`/${path}`, bytes);
    catalogChanged?.();
  };
  return {
    bash,
    fs,
    paths,
    rows,
    get sync() {
      return sync;
    },
    async reopen() {
      await sync.close();
      sync = open();
    },
    read,
    write,
    writeAsset,
  };
}

function linkedBy(command: string): string | undefined {
  return /^ln -s '[^']+' '([^']+)'$/m.exec(command)?.[1];
}

function capturedLogs() {
  const info: { data: unknown; message: string }[] = [];
  const previous = setRuntimeLoggerFactory((name) => ({
    error() {},
    warn() {},
    debug() {},
    info(data, message) {
      if (name === 'skill-copy-sync') info.push({ data, message });
    },
  }));
  return { info, restore: () => setRuntimeLoggerFactory(previous) };
}

async function conversionHarness(
  input: Record<string, string>,
  rows: readonly SkillCopyPlacement[],
  link: (copyPath: string) => 'linked' | 'stale' | 'busy' = () => 'linked',
) {
  const conversion = { done: false, finished: 0 };
  const links: { copyPath: string; heads: string[] }[] = [];
  const state: { paths?: Set<string> } = {};
  const harness = await setup(
    input,
    rows,
    async (command, bash, expectedHeads) => {
      const copyPath = linkedBy(command);
      if (copyPath === undefined)
        return { kind: 'ran', run: await bash.exec(command) } as ExecCallOutcome;
      links.push({ copyPath, heads: expectedHeads.map((head) => head.name).sort() });
      const outcome = link(copyPath);
      if (outcome === 'stale') throw new StaleStagedWriteError();
      if (outcome === 'busy')
        return { kind: 'busy', error: { code: 'project-busy', message: 'busy', retryable: true } };
      for (const path of state.paths ?? [])
        if (path.startsWith(`${copyPath}/`)) state.paths?.delete(path);
      return { kind: 'ran', run: { exitCode: 0 } } as ExecCallOutcome;
    },
    undefined,
    false,
    {},
    conversion,
  );
  state.paths = harness.paths;
  return Object.assign(harness, { conversion, links });
}

test('copy refresh resolves file-to-directory changes before acknowledging the hash', async () => {
  const old = { 'SKILL.md': skillMd('# Old'), references: 'old\n' };
  const next = { 'SKILL.md': skillMd('# New'), 'references/a.md': 'new\n' };
  const copy = '.cursor/skills/pdf';
  const harness = await setup(
    {
      '.agents/skills/pdf/SKILL.md': next['SKILL.md'],
      '.agents/skills/pdf/references/a.md': next['references/a.md'],
      [`${copy}/SKILL.md`]: old['SKILL.md'],
      [`${copy}/references`]: old.references,
    },
    [{ skillName: 'pdf', copyPath: copy, syncedHash: await folderHash(old) }],
  );
  try {
    await harness.sync.settled();
    expect(await harness.read(`${copy}/SKILL.md`)).toBe(next['SKILL.md']);
    expect(await harness.read(`${copy}/references/a.md`)).toBe('new\n');
    expect(harness.rows.get(copy)?.syncedHash).toBe(await folderHash(next));
  } finally {
    await harness.sync.close();
  }
});

test('surviving unchanged copies gain a source after the original source is removed', async () => {
  const old = skillMd('# Old');
  const a = '.claude/skills/pdf';
  const b = '.cursor/skills/pdf';
  const hash = await folderHash({ 'SKILL.md': old });
  const harness = await setup(
    { [`${a}/SKILL.md`]: old, [`${b}/SKILL.md`]: old },
    [a, b].map((copyPath) => ({ skillName: 'pdf', copyPath, syncedHash: hash })),
  );
  try {
    await harness.sync.settled();
    expect(harness.rows.size).toBe(1);
    const source = [a, b].find((path) => !harness.rows.has(path));
    const copy = [a, b].find((path) => harness.rows.has(path));
    if (!source || !copy) throw new Error('no surviving source and copy');
    await harness.write(`${source}/SKILL.md`, skillMd('# New'));
    await harness.sync.settled();
    expect(await harness.read(`${copy}/SKILL.md`)).toBe(skillMd('# New'));
  } finally {
    await harness.sync.close();
  }
});

test('a refresh armed by a bound request runs its copy writes and placement records unscoped', async () => {
  const copy = '.cursor/skills/pdf';
  const old = skillMd('# Old');
  const harness = await setup(
    { '.agents/skills/pdf/SKILL.md': old, [`${copy}/SKILL.md`]: old },
    [],
    undefined,
    undefined,
    true,
  );
  try {
    await expect
      .poll(() => harness.rows.get(copy)?.syncedHash, { timeout: 4000 })
      .toBe(await folderHash({ 'SKILL.md': old }));
    await withBrainActionScope({ require: async () => ({ assertCurrent() {} }) }, () =>
      harness.write('.agents/skills/pdf/SKILL.md', skillMd('# New')),
    );
    await expect
      .poll(() => harness.rows.get(copy)?.syncedHash, { timeout: 4000 })
      .toBe(await folderHash({ 'SKILL.md': skillMd('# New') }));
    expect(await harness.read(`${copy}/SKILL.md`)).toBe(skillMd('# New'));
  } finally {
    await harness.sync.close();
  }
});

test('a busy refresh retries without another file event', async () => {
  const copy = '.cursor/skills/pdf';
  const old = skillMd('# Old');
  let calls = 0;
  const harness = await setup(
    { '.agents/skills/pdf/SKILL.md': skillMd('# New'), [`${copy}/SKILL.md`]: old },
    [{ skillName: 'pdf', copyPath: copy, syncedHash: await folderHash({ 'SKILL.md': old }) }],
    async (command, bash) => {
      calls++;
      if (calls === 1)
        return { kind: 'busy', error: { code: 'brain-busy', message: 'busy', retryable: true } };
      return { kind: 'ran', run: await bash.exec(command) } as ExecCallOutcome;
    },
  );
  try {
    await harness.sync.settled();
    await expect
      .poll(() => harness.read(`${copy}/SKILL.md`), { timeout: 4000 })
      .toBe(skillMd('# New'));
    expect(calls).toBeGreaterThan(1);
  } finally {
    await harness.sync.close();
  }
});

function refusedBy(code: RefusalCode, path: string): ExecCallOutcome {
  return {
    kind: 'refused',
    run: {
      stdout: '',
      stderr: '',
      exitCode: 1,
      cwd: '/project',
      reads: [],
      assetReads: [],
      filesRead: [],
      namesWithTagCharacters: [],
      refusal: refusalOf(code, 'write', path),
      changes: undefined,
    },
  };
}

test('a refresh refused while an upload is in progress in the copy retries until it applies', async () => {
  const copy = '.cursor/skills/pdf';
  const old = skillMd('# Old');
  let calls = 0;
  const harness = await setup(
    { '.agents/skills/pdf/SKILL.md': skillMd('# New'), [`${copy}/SKILL.md`]: old },
    [{ skillName: 'pdf', copyPath: copy, syncedHash: await folderHash({ 'SKILL.md': old }) }],
    async (command, bash) => {
      calls++;
      if (calls === 1) return refusedBy('asset-uploading', `${copy}/references/scan.png`);
      return { kind: 'ran', run: await bash.exec(command) } as ExecCallOutcome;
    },
  );
  try {
    await harness.sync.settled();
    await expect
      .poll(() => harness.read(`${copy}/SKILL.md`), { timeout: 4000 })
      .toBe(skillMd('# New'));
    expect(calls).toBe(2);
  } finally {
    await harness.sync.close();
  }
});

test('a refresh the store refuses outright is not retried until the skill changes again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const copy = '.cursor/skills/pdf';
  const old = skillMd('# Old');
  const refused: string[] = [];
  const harness = await setup(
    { '.agents/skills/pdf/SKILL.md': skillMd('# New'), [`${copy}/SKILL.md`]: old },
    [{ skillName: 'pdf', copyPath: copy, syncedHash: await folderHash({ 'SKILL.md': old }) }],
    async (command) => {
      refused.push(command);
      return refusedBy('name-collision', `${copy}/SKILL.md`);
    },
  );
  try {
    await harness.sync.settled();
    expect(refused).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    await harness.sync.settled();
    expect(refused).toHaveLength(1);
    expect(await harness.read(`${copy}/SKILL.md`)).toBe(old);
    await harness.write('.agents/skills/pdf/SKILL.md', skillMd('# Newer'));
    await harness.sync.settled();
    expect(refused).toHaveLength(2);
  } finally {
    await harness.sync.close();
    vi.useRealTimers();
  }
});

test('copy refresh processes one skill before reading the next skill', async () => {
  const events: string[] = [];
  const old = skillMd('# Old');
  const next = skillMd('# New');
  const hash = await folderHash({ 'SKILL.md': old });
  const oldNotes = skillMd('# Old', 'notes');
  const nextNotes = skillMd('# New', 'notes');
  const harness = await setup(
    {
      '.agents/skills/pdf/SKILL.md': next,
      '.cursor/skills/pdf/SKILL.md': old,
      '.agents/skills/notes/SKILL.md': nextNotes,
      '.cursor/skills/notes/SKILL.md': oldNotes,
    },
    [
      { skillName: 'pdf', copyPath: '.cursor/skills/pdf', syncedHash: hash },
      {
        skillName: 'notes',
        copyPath: '.cursor/skills/notes',
        syncedHash: await folderHash({ 'SKILL.md': oldNotes }),
      },
    ],
    async (command, bash) => {
      events.push('refresh');
      return { kind: 'ran', run: await bash.exec(command) } as ExecCallOutcome;
    },
    (name) => events.push(`read:${name}`),
  );
  try {
    await harness.sync.settled();
    expect(events.indexOf('refresh')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('refresh')).toBeLessThan(
      events.indexOf('read:.agents/skills/notes/SKILL'),
    );
    expect(await harness.read('.cursor/skills/pdf/SKILL.md')).toBe(next);
    expect(await harness.read('.cursor/skills/notes/SKILL.md')).toBe(nextNotes);
  } finally {
    await harness.sync.close();
  }
});

test('copy refresh preserves binary bytes when only the canonical companion changes', async () => {
  const source = '.agents/skills/pdf';
  const copy = '.cursor/skills/pdf';
  const before = new Uint8Array([0, 255, 128]);
  const after = new Uint8Array([255, 0, 10, 128]);
  const harness = await setup(
    { [`${source}/SKILL.md`]: skillMd('# Skill'), [`${copy}/SKILL.md`]: skillMd('# Skill') },
    [],
    undefined,
    undefined,
    false,
    { [`${source}/run.bin`]: before, [`${copy}/run.bin`]: before },
  );
  try {
    await harness.sync.settled();
    const oldHash = harness.rows.get(copy)?.syncedHash;
    expect(oldHash).toBeDefined();
    await harness.writeAsset(`${source}/run.bin`, after);
    await harness.sync.settled();
    expect(await harness.fs.readFileBuffer(`/${copy}/run.bin`)).toEqual(after);
    expect(harness.rows.get(copy)?.syncedHash).not.toBe(oldHash);
  } finally {
    await harness.sync.close();
  }
});

test('the one-time pass turns each recorded copy that matches its source into a link and keeps the rest', async () => {
  const source = skillMd('# Current');
  const stale = skillMd('# Stale');
  const logs = capturedLogs();
  const harness = await conversionHarness(
    {
      '.agents/skills/pdf/SKILL.md': source,
      '.claude/skills/pdf/SKILL.md': source,
      '.cursor/skills/pdf/SKILL.md': skillMd('# Edited on its own'),
      '.opencode/skills/pdf/SKILL.md': stale,
      '.pi/skills/pdf/SKILL.md': source,
    },
    [
      { skillName: 'pdf', copyPath: '.claude/skills/pdf', syncedHash: 'recorded' },
      { skillName: 'pdf', copyPath: '.cursor/skills/pdf', syncedHash: 'recorded' },
      {
        skillName: 'pdf',
        copyPath: '.opencode/skills/pdf',
        syncedHash: await folderHash({ 'SKILL.md': stale }),
      },
    ],
  );
  try {
    await harness.sync.settled();
    expect(harness.links).toEqual([
      {
        copyPath: '.claude/skills/pdf',
        heads: ['.agents/skills/pdf/SKILL', '.claude/skills/pdf/SKILL'],
      },
      {
        copyPath: '.opencode/skills/pdf',
        heads: ['.agents/skills/pdf/SKILL', '.opencode/skills/pdf/SKILL'],
      },
    ]);
    expect(await harness.read('.cursor/skills/pdf/SKILL.md')).toBe(skillMd('# Edited on its own'));
    expect(harness.conversion).toEqual({ done: true, finished: 1 });
    expect(harness.rows.size).toBe(0);
    expect(logs.info.map(({ data }) => data)).toEqual([{ converted: 2, skipped: 1 }]);
  } finally {
    await harness.sync.close();
    logs.restore();
  }
});

test('the pass links a copy to its source by a relative path in one guarded command', async () => {
  const commands: string[] = [];
  const conversion = { done: false, finished: 0 };
  const harness = await setup(
    {
      '.agents/skills/pdf/SKILL.md': skillMd('# Same'),
      '.claude/skills/pdf/SKILL.md': skillMd('# Same'),
    },
    [{ skillName: 'pdf', copyPath: '.claude/skills/pdf', syncedHash: 'recorded' }],
    async (command) => {
      commands.push(command);
      return { kind: 'ran', run: { exitCode: 0 } } as ExecCallOutcome;
    },
    undefined,
    false,
    {},
    conversion,
  );
  try {
    await harness.sync.settled();
    expect(commands).toEqual([
      "set -e\nrm -rf '.claude/skills/pdf'\nln -s '../../.agents/skills/pdf' '.claude/skills/pdf'",
    ]);
  } finally {
    await harness.sync.close();
  }
});

test('a copy whose stored heads moved before the pass committed stays a copy and counts as skipped', async () => {
  const same = skillMd('# Same');
  const logs = capturedLogs();
  const harness = await conversionHarness(
    { '.agents/skills/pdf/SKILL.md': same, '.claude/skills/pdf/SKILL.md': same },
    [{ skillName: 'pdf', copyPath: '.claude/skills/pdf', syncedHash: 'recorded' }],
    () => 'stale',
  );
  try {
    await harness.sync.settled();
    expect(harness.links.map(({ copyPath }) => copyPath)).toEqual(['.claude/skills/pdf']);
    expect(harness.paths.has('.claude/skills/pdf/SKILL.md')).toBe(true);
    expect(harness.conversion).toEqual({ done: true, finished: 1 });
    expect(logs.info.map(({ data }) => data)).toEqual([{ converted: 0, skipped: 1 }]);
  } finally {
    await harness.sync.close();
    logs.restore();
  }
});

test('a pass stopped part way finishes on the next start without converting a copy twice', async () => {
  const same = skillMd('# Same');
  let busy = true;
  const harness = await conversionHarness(
    {
      '.agents/skills/pdf/SKILL.md': same,
      '.claude/skills/pdf/SKILL.md': same,
      '.cursor/skills/pdf/SKILL.md': same,
    },
    [
      { skillName: 'pdf', copyPath: '.claude/skills/pdf', syncedHash: 'recorded' },
      { skillName: 'pdf', copyPath: '.cursor/skills/pdf', syncedHash: 'recorded' },
    ],
    (copyPath) => (copyPath === '.cursor/skills/pdf' && busy ? 'busy' : 'linked'),
  );
  try {
    await harness.sync.settled();
    expect(harness.conversion).toEqual({ done: false, finished: 0 });
    busy = false;
    await harness.reopen();
    await harness.sync.settled();
    expect(harness.links.map(({ copyPath }) => copyPath)).toEqual([
      '.claude/skills/pdf',
      '.cursor/skills/pdf',
      '.cursor/skills/pdf',
    ]);
    expect(harness.conversion).toEqual({ done: true, finished: 1 });
    await harness.reopen();
    await harness.sync.settled();
    expect(harness.links).toHaveLength(3);
    expect(harness.conversion.finished).toBe(1);
  } finally {
    await harness.sync.close();
  }
});

test('a brain whose pass finished runs no copy sync and records no copies', async () => {
  const stale = skillMd('# Stale');
  const commands: string[] = [];
  const conversion = { done: true, finished: 1 };
  const harness = await setup(
    { '.agents/skills/pdf/SKILL.md': skillMd('# Current'), '.cursor/skills/pdf/SKILL.md': stale },
    [
      {
        skillName: 'pdf',
        copyPath: '.cursor/skills/pdf',
        syncedHash: await folderHash({ 'SKILL.md': stale }),
      },
    ],
    async (command) => {
      commands.push(command);
      return { kind: 'ran', run: { exitCode: 0 } } as ExecCallOutcome;
    },
    undefined,
    false,
    {},
    conversion,
  );
  try {
    await harness.sync.settled();
    await harness.sync.record('pdf', ['.agents/skills/pdf']);
    expect(commands).toEqual([]);
    expect(await harness.read('.cursor/skills/pdf/SKILL.md')).toBe(stale);
    expect([...harness.rows.keys()]).toEqual(['.cursor/skills/pdf']);
  } finally {
    await harness.sync.close();
  }
});
