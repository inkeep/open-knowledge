import { readFileSync } from 'node:fs';
import {
  ERROR_NAMES,
  ERROR_PAGES_URL,
  errorPageUrl,
  isErrorName,
} from '@inkeep/openknowledge-core/public-api/errors/names';
import {
  WARNING_CODE_MEANINGS,
  WARNING_CODES,
  WARNING_PAGES_URL,
} from '@inkeep/openknowledge-core/public-api/warning-codes';
import { getTableOfContents } from 'fumadocs-core/content/toc';
import { getSlugs } from 'fumadocs-core/source';
import type { Nodes } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { expect, test } from 'vitest';
import { type CodePage, errorsPage, warningsPage } from './code-pages';
import { absoluteSiteUrl, SITE_URL } from './site';

const expectedApiBase = 'https://openknowledge.com/docs';
const names = Object.keys(ERROR_NAMES).filter(isErrorName);

function body(page: CodePage): string {
  return page.content.replace(/^---\n[\s\S]*?\n---\n/, '');
}

test('API links use the published error and warning destinations', () => {
  expect(names).toHaveLength(Object.keys(ERROR_NAMES).length);
  expect(ERROR_PAGES_URL).toBe(`${expectedApiBase}/errors`);
  expect(WARNING_PAGES_URL).toBe(`${expectedApiBase}/warnings`);
  for (const name of names) {
    expect(errorPageUrl(name)).toBe(`${expectedApiBase}/errors#${name}`);
  }
});

test.each([
  { leaf: 'errors', page: errorsPage(), keys: names },
  { leaf: 'warnings', page: warningsPage(), keys: WARNING_CODES },
])('publishes $leaf with one sorted anchor per code', ({ leaf, page, keys }) => {
  expect(keys.length).toBeGreaterThan(0);
  expect(page.file).toBe(`${leaf}.mdx`);
  expect(page.path).toBe(`/docs/${getSlugs(page.file).join('/')}`);
  expect(absoluteSiteUrl(page.path)).toBe(`${SITE_URL}/docs/${leaf}`);
  const ids = getTableOfContents(body(page)).map((item) => item.url);
  expect(ids).toEqual(keys.toSorted().map((key) => `#${key}`));
  expect(new Set(ids).size).toBe(keys.length);
  expect(readFileSync(new URL(`../../content/${page.file}`, import.meta.url), 'utf8')).toBe(
    page.content,
  );
});

const parser = unified().use(remarkParse).use(remarkMdx).use(remarkGfm);

function text(node: Nodes): string {
  if ('value' in node && typeof node.value === 'string') return node.value;
  return 'children' in node ? node.children.map(text).join('') : '';
}

function renderedSections(page: CodePage) {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const node of parser.parse(body(page)).children) {
    if (node.type === 'heading' && node.depth === 2) {
      current = [];
      sections.set(text(node), current);
    } else if (current) {
      current.push(text(node));
    }
  }
  return sections;
}

test('each error section renders its name, meaning and problem type', () => {
  const sections = renderedSections(errorsPage());
  expect([...sections.keys()]).toEqual(names.toSorted());
  for (const name of names) {
    expect(sections.get(name), name).toEqual([
      text(parser.parse(ERROR_NAMES[name])),
      `Problem type: urn:openknowledge:error:${name}`,
    ]);
  }
});

test('each warning section renders its code and meaning as a sentence', () => {
  const sections = renderedSections(warningsPage());
  expect([...sections.keys()]).toEqual(WARNING_CODES.toSorted());
  for (const code of WARNING_CODES) {
    const meaning = text(parser.parse(WARNING_CODE_MEANINGS[code]));
    expect(sections.get(code), code).toEqual([
      `${meaning.charAt(0).toUpperCase()}${meaning.slice(1)}.`,
    ]);
  }
});

test('explains how to identify errors and when to retry unknown ones', () => {
  const intro = body(errorsPage()).split('\n## ')[0];
  expect(intro).toContain('file transfers and downloads included');
  expect(intro).toContain('no `data.type` gives the name in `code`');
  expect(intro).toContain('`PLAN_LIMIT` for `plan-limit`');
  expect(intro).toContain('carries `data.type`');
  expect(intro).toContain('urn:openknowledge:error:document-not-found');
  expect(intro).toContain('non-`/v1` HTTP error sent as `application/problem+json`');
  expect(intro).not.toContain('upload, import and file download');
  expect(intro).toContain('/docs/errors#plan-limit');
  expect(intro).toContain(
    'by its HTTP status, and retry it only when the response includes `Retry-After`',
  );
  expect(intro).toContain('by its `retryable` and message');
  expect(intro).toContain('[API reference](https://app.openknowledge.com/v1/docs)');
});

test('explains which warning field to branch on and how to handle an unknown code', () => {
  const intro = body(warningsPage()).split('\n## ')[0];
  expect(intro).toContain('Branch on `code`');
  expect(intro).toContain('show `detail` for a code you do not know');
  expect(intro).toContain('/docs/warnings#skill_copy_kept');
  expect(intro).toContain('[API reference](https://app.openknowledge.com/v1/docs)');
});
