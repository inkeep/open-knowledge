import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ASSET_AGENT_LINK_TTL_MS } from '@inkeep/openknowledge-core/asset-constants';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import { CLOUD_UPLOAD_AGENT_HOLD_MS } from '@inkeep/openknowledge-core/uploads';
import { describe, expect, test } from 'vitest';
import { INLINE_UPLOAD_MAX_BYTES } from './generated/extras/upload.ts';
import { requiredGeneratedTool } from './generated/tools/assemble.ts';
import { READ_FILE_IMAGE_MAX_BYTES } from './generated/tools/registry.ts';

const uploadToolConfig = requiredGeneratedTool('upload').config;

const READ_FILE_IMAGE_LIMIT = `${READ_FILE_IMAGE_MAX_BYTES / 1024} KiB`;

function docsPage(path: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../../../../../docs/content/${path}`, import.meta.url)),
    'utf8',
  );
}

function section(page: string, heading: string): string {
  const start = page.indexOf(`\n## ${heading}\n`);
  if (start === -1) return '';
  const end = page.indexOf('\n## ', start + 1);
  return page.slice(start, end === -1 ? undefined : end);
}

const MCP_REFERENCE = docsPage('reference/mcp.mdx');
const ASSETS_PAGE = docsPage('features/assets-and-embeds.mdx');
const UPLOAD_AND_READ = section(MCP_REFERENCE, 'Upload and read files in cloud brains');
const FILES = section(MCP_REFERENCE, 'Files in cloud brains');

const OPS = uploadToolConfig.inputSchema.shape.op.unwrap().options.map((option) => ({
  kind: option.shape.kind.value,
  takes: Object.keys(option.shape)
    .filter((field) => field !== 'kind')
    .sort(),
}));

const OP_ROWS = UPLOAD_AND_READ.split('\n')
  .filter((line) => /^\| `[a-z_]+` \|/.test(line))
  .map((line) => {
    const cells = line.split('|').map((cell) => cell.trim());
    return {
      kind: /`([^`]+)`/.exec(cells[1] ?? '')?.[1] ?? '',
      takes: [...(cells[2] ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1]).sort(),
    };
  });

const minutes = (ms: number) => `${ms / 60_000} minutes`;

describe('the MCP reference on uploading and reading cloud files', () => {
  test('has its own section', () => {
    expect(UPLOAD_AND_READ).not.toBe('');
  });

  test('lists every upload op, and nothing else', () => {
    expect(OP_ROWS.map((row) => row.kind).sort()).toEqual(OPS.map((op) => op.kind).sort());
  });

  test.each(OPS)('names exactly the inputs `$kind` takes', ({ kind, takes }) => {
    expect(OP_ROWS.find((row) => row.kind === kind)?.takes).toEqual(takes);
  });

  test('lists the doors best first, with base64 last', () => {
    const doors = [
      '`path`',
      `\`${DESKTOP_PRODUCTS.stable.cliCommandName} upload FILE --brain SCOPE/NAME\``,
      '`op.kind: "create"`',
      '`op.kind: "request"`',
      '`content`',
    ].map((door) => UPLOAD_AND_READ.indexOf(door));
    expect(doors.every((position) => position >= 0)).toBe(true);
    expect([...doors].sort((a, b) => a - b)).toEqual(doors);
  });

  test('states the limits the tools enforce', () => {
    expect(UPLOAD_AND_READ).toContain(`up to ${INLINE_UPLOAD_MAX_BYTES / (1024 * 1024)} MiB`);
    expect(UPLOAD_AND_READ).toContain(`once ${minutes(CLOUD_UPLOAD_AGENT_HOLD_MS)} pass`);
    expect(UPLOAD_AND_READ).toContain(`at most ${READ_FILE_IMAGE_LIMIT}`);
    expect(UPLOAD_AND_READ).toContain(`at most ${minutes(ASSET_AGENT_LINK_TTL_MS)} after`);
  });

  test('gives exec download links the agent link life', () => {
    expect(FILES).toContain(`valid for up to ${minutes(ASSET_AGENT_LINK_TTL_MS)}`);
    expect(FILES).not.toContain('60 minutes');
  });

  test('the assets page states the same hold and link life', () => {
    expect(ASSETS_PAGE).toContain(`discarded after ${minutes(CLOUD_UPLOAD_AGENT_HOLD_MS)}`);
    expect(ASSETS_PAGE).toContain(`works for ${minutes(ASSET_AGENT_LINK_TTL_MS)}`);
  });

  test.each([
    ['the MCP reference', MCP_REFERENCE],
    ['the assets page', ASSETS_PAGE],
  ])('%s teaches no part URL', (_, page) => {
    expect(page).not.toMatch(/\/parts\/|uploads\/(?:\{|:|<)?upload_?id/i);
  });
});
