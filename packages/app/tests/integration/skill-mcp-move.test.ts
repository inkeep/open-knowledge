import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  cliFetch,
  createTestServer,
  globalSkills,
  HARNESS_BOOT_TIMEOUT_MS,
  recheckLocalFiles,
  type TestServer,
} from './test-harness.ts';

let server: TestServer;
let fixtureRoot: string;
const postTo = (url: string, body: Record<string, unknown>) =>
  cliFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const post = (path: string, body: Record<string, unknown>) =>
  postTo(`http://127.0.0.1:${server.port}${path}`, body);

function retentionLedgerPath(): string {
  return join(fixtureRoot, 'home', '.openknowledge', 'local', 'skill-move-retained.json');
}

function retentionLedger(): Record<string, Record<string, unknown>> {
  const path = retentionLedgerPath();
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, 'utf8')).retained;
}

function writeRetentionLedger(retained: Record<string, Record<string, unknown>>): string {
  const path = retentionLedgerPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ schema: 1, retained }));
  return path;
}

function retainedRecord(name: string, sourceState: string, retainedContentHash: unknown) {
  return {
    [`global:${name}`]: {
      retainedAt: '2026-01-01T00:00:00.000Z',
      from: `project:${name}`,
      to: `global:${name}`,
      sourceState,
      reason: 'UNLINK_FAILED',
      retainedContentHash,
    },
  };
}

function seedSkill(root: string, name: string, hostDir = '.claude'): string {
  const dir = join(root, hostDir, 'skills', name);
  mkdirSync(dir, { recursive: true });
  const text = `---\nname: ${name}\ndescription: Bundle\nmetadata:\n  pack: sample-pack\n  custom: keep-me\n---\n\nBody stays byte-identical.\n`;
  writeFileSync(join(dir, 'SKILL.md'), text);
  return text;
}

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'ok-mcp-move-'));
  const home = join(fixtureRoot, 'home');
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  server = await createTestServer({ configHomedirOverride: home });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('MCP cross-scope move', () => {
  test('a built-in destination name is refused by naming the destination, not the source', async () => {
    const fromName = 'builtin-dest-original';
    seedSkill(server.contentDir, fromName);

    const response = await post('/v1/local/skills/move-scope', {
      name: fromName,
      toName: 'openknowledge',
      fromScope: 'brain',
      toScope: 'global',
    });
    const result = await response.json();

    expect(response.status).toBe(400);
    expect(result.data.moveState).toBe('nothing_written');
    expect(result.message).toContain('"openknowledge" is a built-in skill name');
    expect(result.message).not.toContain(fromName);
    expect(existsSync(join(server.contentDir, '.claude', 'skills', fromName, 'SKILL.md'))).toBe(
      true,
    );
  });

  test('a destination directory with no readable SKILL.md is not reported as a skill to delete', async () => {
    const fromName = 'stray-occupant-original';
    const toName = 'stray-occupant-renamed';
    seedSkill(server.contentDir, fromName);
    const occupant = join(fixtureRoot, 'home', '.agents', 'skills', toName);
    mkdirSync(join(occupant, 'references'), { recursive: true });
    writeFileSync(join(occupant, 'references', 'kept.txt'), 'Left behind by hand.');
    await recheckLocalFiles(server);

    const response = await post('/v1/local/skills/move-scope', {
      name: fromName,
      toName,
      fromScope: 'brain',
      toScope: 'global',
    });
    const result = await response.json();

    expect(response.status).toBe(409);
    expect(result.data.moveState).toBe('nothing_written');
    expect(result.data.retentionLedger).toBeUndefined();
    expect(result.message).toContain('no readable SKILL.md');
    expect(result.message).not.toContain('Delete or rename it first');
    expect(readFileSync(join(occupant, 'references', 'kept.txt'), 'utf8')).toBe(
      'Left behind by hand.',
    );
  });

  test('a record whose retained copy is gone does not warn about a copy that is not there', async () => {
    const name = 'retention-stale';
    seedSkill(server.contentDir, name);
    await recheckLocalFiles(server);
    const elsewhere = join(fixtureRoot, 'home', '.cursor', 'skills', name);
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(
      join(elsewhere, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Occupant\n---\n\nElsewhere.\n`,
    );
    const ledger = join(fixtureRoot, 'home', '.openknowledge', 'local', 'skill-move-retained.json');
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(
      ledger,
      JSON.stringify({
        schema: 1,
        retained: {
          [`global:${name}`]: {
            retainedAt: '2026-01-01T00:00:00.000Z',
            from: `project:${name}`,
            to: `global:${name}`,
            sourceState: 'lossy',
            reason: 'UNLINK_FAILED',
          },
        },
      }),
    );

    const response = await post('/v1/local/skills/move-scope', {
      name,
      fromScope: 'brain',
      toScope: 'global',
    });
    const refused = await response.json();

    expect(existsSync(join(fixtureRoot, 'home', '.claude', 'skills', name))).toBe(false);
    expect(response.status).toBe(409);
    expect(refused.data.moveState).toBe('nothing_written');
    expect(refused.message).not.toContain('Do NOT delete it');
    expect(refused.message).not.toContain('only copy');
    rmSync(elsewhere, { recursive: true, force: true });
    rmSync(ledger, { force: true });
  });

  test('an unreadable ledger refuses without telling the operator to delete the occupant', async () => {
    const name = 'retention-unreadable-ledger';
    seedSkill(server.contentDir, name);
    await recheckLocalFiles(server);
    const destination = join(fixtureRoot, 'home', '.agents', 'skills', name);
    mkdirSync(destination, { recursive: true });
    writeFileSync(
      join(destination, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Occupant\n---\n\nOccupant body.\n`,
    );
    const ledger = join(fixtureRoot, 'home', '.openknowledge', 'local', 'skill-move-retained.json');
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, '{"schema":1,"retained":{"global:');

    try {
      const response = await post('/v1/local/skills/move-scope', {
        name,
        fromScope: 'brain',
        toScope: 'global',
      });
      const refused = await response.json();

      expect(response.status).toBe(409);
      expect(refused.data.moveState).toBe('nothing_written');
      expect(refused.data.retentionLedger).toBe('unreadable');
      expect(refused.message).toContain('could not read its retained-destination ledger');
      expect(refused.message).toContain('Do NOT delete it before comparing it against the source');
      expect(refused.message).not.toContain('Delete or rename it first');
      expect(readFileSync(ledger, 'utf8')).toBe('{"schema":1,"retained":{"global:');
    } finally {
      rmSync(destination, { recursive: true, force: true });
      rmSync(join(server.contentDir, '.claude', 'skills', name), { recursive: true, force: true });
      rmSync(ledger, { force: true });
    }
  });

  test('a collision at a non-default host root stays an ordinary delete-or-rename refusal', async () => {
    const name = 'collision-off-default-root';
    const home = join(fixtureRoot, 'home');
    const source = join(server.contentDir, '.claude', 'skills', name);
    const occupant = join(home, '.cursor', 'skills', name);
    const defaultDestination = join(home, '.agents', 'skills', name);
    seedSkill(server.contentDir, name);
    await recheckLocalFiles(server);
    mkdirSync(occupant, { recursive: true });
    writeFileSync(
      join(occupant, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Occupant\n---\n\nOccupant body.\n`,
    );
    try {
      expect(existsSync(defaultDestination)).toBe(false);
      const response = await post('/v1/local/skills/move-scope', {
        name,
        fromScope: 'brain',
        toScope: 'global',
      });
      const refused = await response.json();

      expect(response.status).toBe(409);
      expect(refused.data.moveState).toBe('nothing_written');
      expect(refused.data.retentionLedger).toBeUndefined();
      expect(refused.message).toMatch(
        / Delete or rename it first; this move will not overwrite it\.$/,
      );
    } finally {
      rmSync(join(home, '.cursor'), { recursive: true, force: true });
      rmSync(source, { recursive: true, force: true });
    }
  });

  test('an unreadable first-time occupant is never reported as delete-or-rename', async (ctx) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      ctx.skip('Requires a non-root POSIX user to enforce file read permissions.');
    }
    const name = 'unreadable-first-collision';
    const source = join(server.contentDir, '.claude', 'skills', name);
    const destination = join(fixtureRoot, 'home', '.agents', 'skills', name);
    const destinationBundleFile = join(destination, 'references', 'data.md');
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Bundle\n---\n\nBody.\n`,
    );
    await recheckLocalFiles(server);
    mkdirSync(join(destination, 'references'), { recursive: true });
    writeFileSync(
      join(destination, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Occupant\n---\n\nOccupant body.\n`,
    );
    writeFileSync(destinationBundleFile, 'Occupant bundle.\n');
    chmodSync(destinationBundleFile, 0o000);
    try {
      expect(retentionLedger()[`global:${name}`]).toBeUndefined();
      const response = await post('/v1/local/skills/move-scope', {
        name,
        fromScope: 'brain',
        toScope: 'global',
      });
      const refused = await response.json();

      expect(response.status).toBe(409);
      expect(refused.data.moveState).toBe('nothing_written');
      expect(refused.data.retentionLedger).toBe('occupant_unverifiable');
      expect(refused.message).toContain('could not read it to determine whether it is a skill');
      expect(refused.message).toContain('Verify it against the source before removing it');
      expect(refused.message).not.toContain('Delete or rename it first');
      expect(refused.message).toContain('(EACCES)');
      expect(refused.message).not.toContain(fixtureRoot);
      expect(existsSync(join(source, 'SKILL.md'))).toBe(true);
    } finally {
      chmodSync(destinationBundleFile, 0o644);
      rmSync(destination, { recursive: true, force: true });
      rmSync(source, { recursive: true, force: true });
    }
  });

  test('a frontmatter region too large to re-key reports both its size and the limit', async () => {
    const fromName = 'oversized-fm-original';
    const toName = 'oversized-fm-renamed';
    const source = join(server.contentDir, '.claude', 'skills', fromName);
    const destination = join(fixtureRoot, 'home', '.agents', 'skills', toName);
    const filler = Array.from(
      { length: 1600 },
      (_, index) => `filler${String(index).padStart(4, '0')}: ${'x'.repeat(48)}`,
    ).join('\n');
    const oversized = `---\nname: ${fromName}\ndescription: Bundle\n${filler}\n---\n\nBody.\n`;
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'SKILL.md'), oversized);
    await recheckLocalFiles(server);

    try {
      const response = await post('/v1/local/skills/move-scope', {
        name: fromName,
        toName,
        fromScope: 'brain',
        toScope: 'global',
      });
      const result = await response.json();

      expect(response.status).toBe(400);
      expect(result.data.moveState).toBe('nothing_written');
      const sized = /region_too_large \(frontmatter region too large: (\d+) > (\d+) bytes\)/.exec(
        result.message,
      );
      expect(sized).not.toBeNull();
      expect(Number(sized?.[1])).toBeGreaterThan(65536);
      expect(sized?.[2]).toBe('65536');
      const named = [`"${fromName}" is still in project scope`];
      expect(named.filter((fragment) => !result.message.includes(fragment))).toEqual([]);
      expect(readFileSync(join(source, 'SKILL.md'), 'utf8')).toBe(oversized);
      expect(existsSync(destination)).toBe(false);
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(destination, { recursive: true, force: true });
    }
  });

  test('an unexpected copy failure directs callers to inspect both locations without claiming rollback', async (ctx) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      ctx.skip('Requires a non-root POSIX user to enforce directory write permissions.');
    }
    const fromName = 'copy-failed-original';
    const toName = 'copy-failed-renamed';
    const original = seedSkill(server.contentDir, fromName);
    await recheckLocalFiles(server);
    const destinationRoot = join(fixtureRoot, 'home', '.agents', 'skills');
    mkdirSync(destinationRoot, { recursive: true });
    chmodSync(destinationRoot, 0o555);
    try {
      const response = await post('/v1/local/skills/move-scope', {
        name: fromName,
        toName,
        fromScope: 'brain',
        toScope: 'global',
      });
      const result = await response.json();
      expect(response.status).toBe(503);
      expect(result.code).toBe('STORAGE_ERROR');
      expect(result.data.moveState).toBe('nothing_written');
      const named = [`Nothing was written; "${fromName}" is still in project scope.`];
      expect(named.filter((fragment) => !result.message.includes(fragment))).toEqual([]);
      expect(
        readFileSync(join(server.contentDir, '.claude', 'skills', fromName, 'SKILL.md'), 'utf8'),
      ).toBe(original);
      expect(existsSync(join(destinationRoot, toName))).toBe(false);
    } finally {
      chmodSync(destinationRoot, 0o755);
    }
  });

  test('a global-to-brain move drops hosts the destination scope cannot host', async () => {
    const name = 'lmstudio-only';
    const home = join(fixtureRoot, 'home');
    const source = join(home, '.lmstudio', 'skills', name);
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Bundle\n---\n\nBody.\n`,
    );

    let movedRel: string | undefined;
    try {
      const response = await post('/v1/local/skills/move-scope', {
        name,
        fromScope: 'global',
        toScope: 'brain',
      });
      const result = await response.json();
      movedRel = result.path;

      expect(response.status).toBe(200);
      expect(result.droppedLocations).toContain('lm-studio');
      expect(existsSync(source)).toBe(false);
      expect(existsSync(join(server.contentDir, '.lmstudio', 'skills', name))).toBe(false);
    } finally {
      if (movedRel !== undefined) {
        rmSync(join(server.contentDir, movedRel), { recursive: true, force: true });
      }
      rmSync(join(home, '.lmstudio'), { recursive: true, force: true });
    }
  });

  test('a duplicate that fails before creating the destination does not claim a started copy', async (ctx) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      ctx.skip('Requires a non-root POSIX user to enforce directory write permissions.');
    }
    const name = 'duplicate-mkdir-blocked';
    const home = join(fixtureRoot, 'home');
    const source = join(home, '.claude', 'skills', name);
    const agentsRoot = join(home, '.agents');
    rmSync(agentsRoot, { recursive: true, force: true });
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Bundle\n---\n\nBody.\n`,
    );
    mkdirSync(agentsRoot, { recursive: true });
    chmodSync(agentsRoot, 0o555);
    try {
      const response = await globalSkills(server, `/${name}/duplicate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ toName: `${name}-copy` }),
      });
      const result = await response.json();

      expect(response.status).toBe(503);
      expect(existsSync(join(agentsRoot, 'skills'))).toBe(false);
      expect(result).toMatchObject({ defined: true, code: 'SERVICE_UNAVAILABLE' });
      expect(JSON.stringify(result)).not.toContain('was started at');
      expect(JSON.stringify(result)).not.toContain('was created at');
    } finally {
      chmodSync(agentsRoot, 0o755);
      rmSync(agentsRoot, { recursive: true, force: true });
      rmSync(source, { recursive: true, force: true });
    }
  });

  test.each([
    { sourceState: 'intact', advice: 'this copy is a redundant duplicate' },
    { sourceState: 'lossy', advice: 'Do NOT delete it before reconciling it against the source' },
  ])(
    'a move onto a copy the ledger retained from a $sourceState source is refused as that copy',
    async ({ sourceState, advice }) => {
      const name = `retained-${sourceState}-copy`;
      const home = join(fixtureRoot, 'home');
      const copy = join(home, '.agents', 'skills', name);
      seedSkill(server.contentDir, name);
      seedSkill(home, name, '.agents');
      const ledger = writeRetentionLedger(
        retainedRecord(name, sourceState, parseSkillDir(copy)?.contentHash),
      );
      await recheckLocalFiles(server);
      try {
        const response = await post('/v1/local/skills/move-scope', {
          name,
          fromScope: 'brain',
          toScope: 'global',
        });
        const refused = await response.json();

        expect([response.status, refused.data.moveState, refused.data.sourceState]).toEqual([
          409,
          'destination_retained_blocking',
          sourceState,
        ]);
        expect(refused.message).toContain(
          `.agents/skills/${name} is a copy this server retained on 2026-01-01T00:00:00.000Z when a move of "project:${name}" failed to remove the source.`,
        );
        expect(refused.message).toContain(advice);
        expect(Object.keys(retentionLedger())).toEqual([`global:${name}`]);
        expect(existsSync(join(server.contentDir, '.claude', 'skills', name, 'SKILL.md'))).toBe(
          true,
        );
      } finally {
        rmSync(copy, { recursive: true, force: true });
        rmSync(join(server.contentDir, '.claude', 'skills', name), {
          recursive: true,
          force: true,
        });
        rmSync(ledger, { force: true });
      }
    },
  );

  test('a record whose copy was replaced is cleared, and the move is refused as an ordinary collision', async () => {
    const name = 'retained-copy-replaced';
    const home = join(fixtureRoot, 'home');
    seedSkill(server.contentDir, name);
    seedSkill(home, name, '.agents');
    const ledger = writeRetentionLedger(retainedRecord(name, 'intact', 'a-copy-that-is-gone'));
    await recheckLocalFiles(server);
    try {
      const response = await post('/v1/local/skills/move-scope', {
        name,
        fromScope: 'brain',
        toScope: 'global',
      });
      const refused = await response.json();

      expect([response.status, refused.data.moveState, refused.data.retentionLedger]).toEqual([
        409,
        'nothing_written',
        undefined,
      ]);
      expect(refused.message).toMatch(
        / Delete or rename it first; this move will not overwrite it\.$/,
      );
      expect(retentionLedger()).toEqual({});
    } finally {
      rmSync(join(home, '.agents', 'skills', name), { recursive: true, force: true });
      rmSync(join(server.contentDir, '.claude', 'skills', name), { recursive: true, force: true });
      rmSync(ledger, { force: true });
    }
  });

  test('a record whose copy cannot be read refuses without vouching for the copy', async (ctx) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      ctx.skip('Requires a non-root POSIX user to enforce file read permissions.');
    }
    const name = 'retained-copy-unreadable';
    const home = join(fixtureRoot, 'home');
    const copy = join(home, '.agents', 'skills', name);
    const bundleFile = join(copy, 'references', 'data.md');
    seedSkill(server.contentDir, name);
    seedSkill(home, name, '.agents');
    mkdirSync(dirname(bundleFile), { recursive: true });
    writeFileSync(bundleFile, 'Retained bundle.\n');
    const ledger = writeRetentionLedger(
      retainedRecord(name, 'intact', parseSkillDir(copy)?.contentHash),
    );
    await recheckLocalFiles(server);
    chmodSync(bundleFile, 0o000);
    try {
      const response = await post('/v1/local/skills/move-scope', {
        name,
        fromScope: 'brain',
        toScope: 'global',
      });
      const refused = await response.json();

      expect([response.status, refused.data.moveState, refused.data.retentionLedger]).toEqual([
        409,
        'nothing_written',
        'occupant_unverifiable',
      ]);
      expect(refused.message).toContain(
        'could not read that directory to confirm the copy is the one it retained (it could not be read (EACCES))',
      );
      expect(refused.message).toContain('Do NOT delete it before comparing it against the source');
      expect(Object.keys(retentionLedger())).toEqual([`global:${name}`]);
    } finally {
      chmodSync(bundleFile, 0o644);
      rmSync(copy, { recursive: true, force: true });
      rmSync(join(server.contentDir, '.claude', 'skills', name), { recursive: true, force: true });
      rmSync(ledger, { force: true });
    }
  });

  test('a move that succeeds clears a record left under its destination name', async () => {
    const name = 'retained-record-cleared';
    seedSkill(server.contentDir, name);
    const ledger = writeRetentionLedger(retainedRecord(name, 'intact', 'a-copy-that-is-gone'));
    await recheckLocalFiles(server);
    try {
      const response = await post('/v1/local/skills/move-scope', {
        name,
        fromScope: 'brain',
        toScope: 'global',
      });

      expect(response.status).toBe(200);
      expect(retentionLedger()).toEqual({});
    } finally {
      rmSync(join(fixtureRoot, 'home', '.agents', 'skills', name), {
        recursive: true,
        force: true,
      });
      rmSync(ledger, { force: true });
    }
  });

  test('an invalid source name is refused with a machine-readable nothing-written state', async () => {
    const response = await post('/v1/local/skills/move-scope', {
      name: 'Invalid Name',
      fromScope: 'brain',
      toScope: 'global',
    });
    const result = await response.json();

    expect(response.status).toBe(400);
    expect(result.data.moveState).toBe('nothing_written');
    expect(result.data.droppedLocations).toEqual([]);
  });

  test('an invalid destination name is refused without touching the source', async () => {
    const name = 'invalid-toname-source';
    const original = seedSkill(server.contentDir, name);

    const response = await post('/v1/local/skills/move-scope', {
      name,
      toName: 'Invalid Name',
      fromScope: 'brain',
      toScope: 'global',
    });
    const result = await response.json();

    expect(response.status).toBe(400);
    expect(result.data.moveState).toBe('nothing_written');
    expect(result.data.droppedLocations).toEqual([]);
    expect(
      readFileSync(join(server.contentDir, '.claude', 'skills', name, 'SKILL.md'), 'utf8'),
    ).toBe(original);
  });
});
