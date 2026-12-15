import { describe, expect, test, vi } from 'vitest';
import { brainToolDefinitions, brainToolJsonSchemas } from './definitions.ts';
import { LARGE_FILE_DOOR } from './generated/extras/upload.ts';
import { requiredGeneratedTool } from './generated/tools/assemble.ts';

const uploadToolConfig = requiredGeneratedTool('upload').config;

import { PART_URL_SHAPE } from './upload-doors.test-helper.ts';

const DOORS_BEST_FIRST = [
  '`path`',
  ' upload FILE --brain SCOPE/NAME`',
  '`op.kind: "create"`',
  '`op.kind: "request"`',
  '`content`',
] as const;

function doorPositions(text: string): number[] {
  return DOORS_BEST_FIRST.map((door) => text.indexOf(door));
}

describe('the upload tool names its doors best first', () => {
  test.each([
    ['the door sentence', LARGE_FILE_DOOR],
    ['the description', uploadToolConfig.description],
  ])("%s names the local path, the app's CLI, the shell, the page, then base64", (_, text) => {
    const positions = doorPositions(text);
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  test('base64 is offered last, as practical only for a file of about 100 KB', () => {
    const base64 = LARGE_FILE_DOOR.indexOf('base64');
    expect(base64).toBeGreaterThan(LARGE_FILE_DOOR.indexOf('`op.kind: "request"`'));
    expect(LARGE_FILE_DOOR.slice(base64)).toContain('practical only up to about 100 KB');
  });

  test('the description reaches the door sentence before any inline field rule', () => {
    const door = uploadToolConfig.description.indexOf(LARGE_FILE_DOOR);
    expect(door).toBeGreaterThanOrEqual(0);
    expect(door).toBeLessThan(uploadToolConfig.description.indexOf('`sha256`'));
  });
});

describe('no agent-facing text teaches building a part URL', () => {
  test('the shape check catches a part URL', () => {
    expect(PART_URL_SHAPE.test('PUT /v1/brains/{brainId}/uploads/{uploadId}/parts/1')).toBe(true);
    expect(PART_URL_SHAPE.test('GET /v1/brains/{brainId}/uploads/usage')).toBe(false);
  });

  test.each(brainToolDefinitions().map((definition) => [definition.name]))('%s', (name) => {
    const definition = brainToolDefinitions().find((entry) => entry.name === name);
    const schema = brainToolJsonSchemas().find((entry) => entry.name === name);
    expect(PART_URL_SHAPE.test(definition?.config.description ?? '')).toBe(false);
    expect(PART_URL_SHAPE.test(JSON.stringify(schema ?? {}))).toBe(false);
  });
});

test('the door sentence tells an agent without a shell that reaches OpenKnowledge, as on claude.ai, to call `request` first', () => {
  const clauses = LARGE_FILE_DOOR.split('; ');
  const noShell = clauses.findIndex((clause) => clause.includes('claude.ai'));
  const create = clauses.findIndex((clause) => clause.includes('`op.kind: "create"`'));
  expect(noShell).toBeGreaterThan(create);
  expect(clauses[noShell]).toContain('`op.kind: "request"` first');
  const largerFile = clauses.find((clause) => clause.includes('larger file'));
  expect(largerFile).toContain('`op.kind: "request"`');
  expect(largerFile).not.toContain(' first');
});

describe('the upload tool an MCP client lists names the app it runs in, its command and its uploads folder', () => {
  test.each([
    ['stable', 'OpenKnowledge', 'openknowledge', '~/.openknowledge/uploads'],
    ['beta', 'OpenKnowledge Beta', 'openknowledge-beta', '~/.openknowledge-beta/uploads'],
    ['cloud', 'OpenKnowledge Cloud', 'openknowledge-cloud', '~/.openknowledge-cloud/uploads'],
  ])('on %s it names %s, `%s` and %s', async (channel, productName, command, uploads) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    vi.resetModules();
    try {
      const { brainToolJsonSchemas: listed } = await import('./definitions.ts');
      const upload = listed().find((tool) => tool.name === 'upload');
      expect(upload?.description).toContain(
        `with the ${productName} app on this computer, pass the file's absolute \`path\` through its local OpenKnowledge MCP; in a shell where \`${command}\` is installed, run \`${command} upload FILE --brain SCOPE/NAME\``,
      );
      const path = upload?.inputSchema.properties?.path;
      expect(typeof path === 'object' ? path.description : undefined).toContain(
        `Only the local OpenKnowledge MCP on a computer where ${productName} is signed in reads it, and only from the folders synced with the brain or the uploads folder of ${productName}, \`${uploads}\``,
      );
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
