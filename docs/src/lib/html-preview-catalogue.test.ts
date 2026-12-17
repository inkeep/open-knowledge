import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { buildReviewedHtmlPreviews, reviewedHtmlPreviewId } from './html-preview-catalogue';

const retiredSource = 'workflows/codebase-wiki.mdx';
const requiredSources = [
  'features/skills/index.mdx',
  'reference/agentic-search.mdx',
  'reference/core-concepts.md',
  'workflows/entity-vault.mdx',
  'workflows/karpathy-llm-wiki.mdx',
];
let content: string | undefined;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'html-preview-catalogue-'));
  content = root;
  const approvals: Record<string, string[]> = {};
  function write(path: string, markup: string) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, ['```html preview', markup, '```', ''].join('\n'));
  }
  function approve(path: string, markup: string) {
    approvals[path] ??= [];
    approvals[path].push(createHash('sha256').update(markup).digest('hex'));
    write(path, markup);
  }
  for (const [index, path] of requiredSources.entries()) approve(path, `<p>Preview ${index}</p>`);
  return { root, write, approve, approvals };
}

afterEach(() => {
  if (content !== undefined) rmSync(content, { recursive: true, force: true });
  content = undefined;
});

test('does not pre-approve preview bytes just because a retired path reappears', () => {
  const { root, write, approve, approvals } = fixture();
  expect(buildReviewedHtmlPreviews(root, approvals).size).toBe(requiredSources.length);
  write(retiredSource, '<p>Historical preview</p>');
  expect(() => buildReviewedHtmlPreviews(root, approvals)).toThrow(
    /codebase-wiki.*approved digests/,
  );
  approve(retiredSource, '<p>Historical preview</p>');
  const previews = [...buildReviewedHtmlPreviews(root, approvals).values()];
  expect(previews).toHaveLength(requiredSources.length + 1);
  expect(previews.some(({ html }) => html.includes('<p>Historical preview</p>'))).toBe(true);
});

test('does not excuse missing required files or a present retired file that cannot be read', () => {
  const { root, approvals } = fixture();
  const link = join(root, retiredSource);
  symlinkSync('not-a-document', link);
  expect(() => buildReviewedHtmlPreviews(root, approvals)).toThrow(/ENOENT.*codebase-wiki/);
  rmSync(link);
  rmSync(join(root, requiredSources[0]));
  expect(() => buildReviewedHtmlPreviews(root, approvals)).toThrow(/ENOENT.*features\/skills/);
});

test('does not excuse a policy error in a reviewed source that is present', () => {
  const { root, approve, approvals } = fixture();
  approve(retiredSource, '<script src="/unreviewed.js"></script>');
  expect(() => buildReviewedHtmlPreviews(root, approvals)).toThrow(
    /External script in reviewed HTML preview/,
  );
});

test('does not let a reviewed filename authorize changed preview markup', () => {
  const { root, write, approvals } = fixture();
  write(requiredSources[0], '<p>A different preview at an approved path</p>');
  expect(() => buildReviewedHtmlPreviews(root, approvals)).toThrow(
    /features\/skills.*approved digests/,
  );
});

test('accepts CRLF line endings in checked-out previews against LF-approved digests while still rejecting changed markup', () => {
  const { root, approvals } = fixture();
  const lfMarkup = '<div>\n  <p>Multi-line preview</p>\n</div>';
  const crlfMarkup = lfMarkup.replaceAll('\n', '\r\n');
  const targetPath = requiredSources[0];
  approvals[targetPath] = [createHash('sha256').update(lfMarkup).digest('hex')];
  writeFileSync(join(root, targetPath), ['```html preview', crlfMarkup, '```', ''].join('\r\n'));

  const previews = buildReviewedHtmlPreviews(root, approvals);
  expect(previews.size).toBe(requiredSources.length);
  const matched = [...previews.values()].find((entry) => entry.markup === lfMarkup);
  expect(matched).toBeDefined();

  writeFileSync(
    join(root, targetPath),
    ['```html preview', crlfMarkup.replace('Multi-line', 'Tampered'), '```', ''].join('\r\n'),
  );
  expect(() => buildReviewedHtmlPreviews(root, approvals)).toThrow(
    /features\/skills.*approved digests/,
  );

  const realPage = readFileSync(join(process.cwd(), 'content', targetPath), 'utf8');
  const fence = /```html preview\r?\n([\s\S]*?)\r?\n```/.exec(realPage);
  if (fence === null) throw new Error(`Missing html preview fence in ${targetPath}`);
  const realMarkup = fence[1];
  expect(reviewedHtmlPreviewId(realMarkup.replace(/\r?\n/g, '\r\n'), targetPath)).toBe(
    reviewedHtmlPreviewId(realMarkup.replace(/\r?\n/g, '\n'), targetPath),
  );
});
