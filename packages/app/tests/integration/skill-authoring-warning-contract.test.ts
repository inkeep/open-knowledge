import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  cliFetch,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from './test-harness.ts';

let server: TestServer;
let sourceRoot: string;
const codes = ['skill_name_vendor_word', 'skill_body_too_long'];
const brainSkills = '/v1/brains/local/skills';
const body = (count: number) => Array.from({ length: count }, (_, i) => `Line ${i}.`).join('\n');
const request = async (
  path: string,
  input: Record<string, unknown>,
  method = 'POST',
  status?: 200 | 201,
) => {
  const response = await cliFetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(
    status ?? (result.outcome === 'created' ? 201 : 200),
  );
  return result;
};

function seed(name: string, lines: number): string {
  const source = join(sourceRoot, name);
  mkdirSync(source, { recursive: true });
  writeFileSync(
    join(source, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Warnings\n---\n${body(lines)}`,
  );
  return source;
}

function expectBrainWarnings(result: { warnings: { code: string; detail: string }[] }): void {
  expect(result.warnings.map(({ code }) => code)).toEqual(codes);
  expect(result.warnings).toEqual([
    { code: 'skill_name_vendor_word', detail: expect.stringContaining('"claude"') },
    { code: 'skill_body_too_long', detail: expect.stringContaining('lines') },
  ]);
}

beforeAll(async () => {
  sourceRoot = mkdtempSync(join(tmpdir(), 'ok-warning-contract-'));
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
  rmSync(sourceRoot, { recursive: true, force: true });
});

describe('authoring warning codes across skill entry points', () => {
  test('create and edit emit each authoring warning once with the matching code', async () => {
    const name = 'claude-write-warning';
    for (const [lines, status] of [
      [601, 201],
      [602, 200],
    ] as const) {
      expectBrainWarnings(
        await request(
          `${brainSkills}/${name}`,
          { body: body(lines), frontmatter: { name, description: 'Warnings' } },
          'PUT',
          status,
        ),
      );
    }
  });

  test('single import and reimport retain warning codes and a no-op reimport returns no warnings', async () => {
    const name = 'claude-single-warning';
    const source = seed(name, 601);
    expectBrainWarnings(await request(`${brainSkills}/import`, { source }));
    seed(name, 602);
    expectBrainWarnings(await request(`${brainSkills}/${name}/reimport`, {}));
    const repeated = await request(`${brainSkills}/${name}/reimport`, {});
    expect(repeated).toMatchObject({ updated: false });
    expect(repeated).not.toHaveProperty('warnings');
  });

  test('import of a skill from a multi-skill source and its reimport retain warning codes', async () => {
    const name = 'claude-bulk-warning';
    seed(name, 601);
    const imported = await request(`${brainSkills}/import`, { source: sourceRoot, skill: name });
    expectBrainWarnings(imported);
    seed(name, 602);
    const refreshed = await request(`${brainSkills}/${name}/reimport`, {});
    expect(refreshed.updated).toBe(true);
    expectBrainWarnings(refreshed);
    const unchanged = await request(`${brainSkills}/${name}/reimport`, {});
    expect(unchanged).toMatchObject({ updated: false });
    expect(unchanged).not.toHaveProperty('warnings');
  });
});
