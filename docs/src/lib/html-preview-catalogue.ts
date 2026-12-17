import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { renderHtmlPreview } from './html-preview-document';

const retiredSources = new Set([
  'workflows/codebase-wiki.mdx',
  'workflows/plain-notes.mdx',
  'workflows/software-lifecycle.mdx',
  'workflows/worldbuilding.mdx',
  'workflows/writing-pipeline.mdx',
]);

const reviewedSources: Readonly<Record<string, readonly string[]>> = {
  'features/skills/index.mdx': ['bc03662dcbedbac1ec063cf03b13a46a3c7e34f9c1bafc5a5ae3984897a0ded6'],
  'reference/agentic-search.mdx': [
    'e46e7761d535f2c4280b43b9cd7375dc622d7520fa5e03dceeb4720e24c593cb',
    '945149b48880b6b518b8850cac606bf2225e275edd2b81e1236f5531805278ea',
    '2b3c22cc0e31f6550e0a6e2537ba80bcc92f96d989f8f8f5ae08617f86bdc3fc',
    '7d255243acb84efc260bc3c4c03c1ee050d1193c5228684d9594b34d335f6e02',
  ],
  'reference/core-concepts.md': [
    'ee9e36bbd42429052ec8d0f043f00099e021e03b7723625bd110493d7bb942f9',
    'b9e2f54f38e51a478e265d2eca70de8a055f861b96749f0b41e72cf7850abedd',
    '65ae0ff511d09827e9bc8ae93d120d74e1b221622622949c2e75aa6520b0a403',
    '91531c209a0f548c82604305f89ac014ccb57f25fcd83e66c251fece001cc2c4',
  ],
  'workflows/entity-vault.mdx': [
    '0b6d8094b642026a4e3ef531a56e693776ed6f364368f180a3a236cad3a3f4a6',
  ],
  'workflows/karpathy-llm-wiki.mdx': [
    '16795512d01f0737fbe4f9a43d6afef34d01a973725b0721bcb2a9cd345bf828',
  ],
};

const markdown = unified().use(remarkParse).use(remarkGfm);
const mdx = unified().use(remarkParse).use(remarkMdx).use(remarkGfm);

export interface PreviewNode {
  type?: string;
  lang?: string | null;
  meta?: string | null;
  value?: string;
  children?: unknown[];
}

interface PreviewDocument {
  html: string;
  policy: string;
  markup: string;
}

interface PreviewElement {
  getAttribute(name: string): string | undefined;
  rawText: string;
  querySelectorAll(selector: string): PreviewElement[];
}

const { parse } = createRequire(import.meta.url)(
  'next/dist/compiled/node-html-parser/index.js',
) as { parse: (html: string) => PreviewElement };

export function isHtmlPreview(node: PreviewNode): boolean {
  return (
    node.type === 'code' && node.lang === 'html' && /(^|\s)preview(\s|$)/.test(node.meta ?? '')
  );
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function* previewMarkup(node: PreviewNode): Iterable<string> {
  if (isHtmlPreview(node)) yield normalizeLineEndings(node.value ?? '');
  for (const child of node.children ?? []) yield* previewMarkup(child as PreviewNode);
}

function previewId(html: string): string {
  return createHash('sha256').update(html).digest('hex');
}

function previewDocument(html: string, path: string, markup: string): PreviewDocument {
  const document = parse(html);
  const destinations = document.querySelectorAll('a[href], area[href], meta[http-equiv]');
  if (
    destinations.some((node) => {
      const href = node.getAttribute('href');
      return href === undefined
        ? node.getAttribute('http-equiv')?.toLowerCase() === 'refresh'
        : !href.startsWith('#');
    })
  ) {
    throw new Error(`Unexpected navigation in reviewed HTML preview: ${path}`);
  }
  const hashes = new Set<string>();
  for (const script of document.querySelectorAll('script')) {
    if (script.getAttribute('src') !== undefined) {
      throw new Error(`External script in reviewed HTML preview: ${path}`);
    }
    const bytes = normalizeLineEndings(script.rawText);
    hashes.add(`'sha256-${createHash('sha256').update(bytes).digest('base64')}'`);
  }
  return {
    html,
    markup,
    policy: [
      'sandbox allow-scripts',
      "default-src 'none'",
      `script-src ${[...hashes].join(' ')}`,
      "script-src-attr 'none'",
      "style-src 'unsafe-inline'",
      'img-src data:',
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
    ].join('; '),
  };
}

let catalogue: ReadonlyMap<string, PreviewDocument> | undefined;

export function buildReviewedHtmlPreviews(
  content: string,
  approved = reviewedSources,
): ReadonlyMap<string, PreviewDocument> {
  const previews = new Map<string, PreviewDocument>();
  for (const path of new Set([...Object.keys(approved), ...retiredSources])) {
    const file = join(content, path);
    if (retiredSources.has(path) && !lstatSync(file, { throwIfNoEntry: false })) continue;
    const source = readFileSync(file, 'utf8');
    const parser = path.endsWith('.mdx') ? mdx : markdown;
    const approvedDigests = new Set(approved[path] ?? []);
    for (const markup of previewMarkup(parser.parse(source))) {
      const html = renderHtmlPreview(markup);
      const preview = previewDocument(html, path, markup);
      const digest = previewId(markup);
      if (!approved[path]?.includes(digest)) throw unreviewedPreview(path);
      approvedDigests.delete(digest);
      previews.set(previewId(html), preview);
    }
    if (approvedDigests.size > 0) throw unreviewedPreview(path);
  }
  return previews;
}

export function reviewedHtmlPreviews(): ReadonlyMap<string, PreviewDocument> {
  if (process.env.NODE_ENV === 'development')
    return buildReviewedHtmlPreviews(join(process.cwd(), 'content'));
  catalogue ??= buildReviewedHtmlPreviews(join(process.cwd(), 'content'));
  return catalogue;
}

function unreviewedPreview(path: string): Error {
  return new Error(
    `HTML preview is not in the reviewed catalogue: ${path}. Review the preview bytes and update the approved digests.`,
  );
}

export function reviewedHtmlPreviewId(markup: string, path = 'unknown source'): string {
  const id = previewId(renderHtmlPreview(normalizeLineEndings(markup)));
  if (!reviewedHtmlPreviews().has(id)) throw unreviewedPreview(path);
  return id;
}
