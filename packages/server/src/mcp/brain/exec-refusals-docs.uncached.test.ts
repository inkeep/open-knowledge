import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LINK_CANDIDATE_PAGE_CAP } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { EXEC_REFUSAL_CODES } from './definitions/exec-refusals.ts';

const MCP_REFERENCE = readFileSync(
  fileURLToPath(new URL('../../../../../docs/content/reference/mcp.mdx', import.meta.url)),
  'utf8',
);

const SECTION_START = MCP_REFERENCE.indexOf('## Files in cloud brains');
const AFTER_START = MCP_REFERENCE.slice(SECTION_START + 1);
const NEXT_HEADING = AFTER_START.search(/\n###? /);
const SECTION = MCP_REFERENCE.slice(
  SECTION_START,
  NEXT_HEADING === -1 ? undefined : SECTION_START + 1 + NEXT_HEADING,
);

const ROWS = SECTION.split('\n')
  .filter((line) => /^\| `[^`]+`/.test(line))
  .map((line) => {
    const cells = line.split('|').map((cell) => cell.trim());
    return {
      code: /`([^`]+)`/.exec(cells[1] ?? '')?.[1] ?? '',
      retryable: cells[2] === '`true`',
    };
  });

describe('the files section of the MCP reference', () => {
  test('exists', () => {
    expect(SECTION_START).toBeGreaterThan(-1);
  });

  test('lists every code an exec command can be refused with, and nothing else', () => {
    expect(ROWS.map((row) => row.code).sort()).toEqual(
      EXEC_REFUSAL_CODES.map((entry) => entry.code).sort(),
    );
  });

  test.each(EXEC_REFUSAL_CODES)('states whether `$code` is retryable', ({ code, retryable }) => {
    expect(ROWS.find((row) => row.code === code)?.retryable).toBe(retryable);
  });
});

const CAP_FIGURE = LINK_CANDIDATE_PAGE_CAP.toLocaleString('en-US');

const CAP_DOCS = [
  '../../../../../docs/content/reference/mcp.mdx',
  '../../../../../docs/content/features/cloud-brains.mdx',
].map((path) => ({
  path,
  text: readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'),
}));

describe('the agent-facing docs that state the link-candidate document cap', () => {
  test.each(CAP_DOCS)('$path states the current cap and no other document count', ({ text }) => {
    const figures = [
      ...text.matchAll(/(\d{1,3}(?:,\d{3})+)(?:[ -][a-z]+){0,2}[ -](?:pages?|documents?)\b/g),
    ].map((match) => match[1]);
    expect(figures).toContain(CAP_FIGURE);
    expect(new Set(figures)).toEqual(new Set([CAP_FIGURE]));
  });
});
