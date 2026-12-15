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
  'features/skills/index.mdx': ['e921e6597be529b0578ccdb9cce4a6f4eccc0383f14a6a6676a2d99c86057f0c'],
  'reference/agentic-search.mdx': [
    'e46e7761d535f2c4280b43b9cd7375dc622d7520fa5e03dceeb4720e24c593cb',
    'c6793e9286a55e07a6c8a5e1d4b93e2549b37f1bd33f24859d0c6a1097d53e68',
    '6142353610294097f6e4d7ad1f5775b5968a5a6580f45635054720f0d4a5611b',
    'b059561971f918e7ef93f9e250475a47e6c88c5658731fde692d8bc1fe2df35b',
    'bf3e97012fd16824145df02b665e4975e445969281cdbf2965f0bd28105f3ad2',
  ],
  'reference/core-concepts.md': [
    '9681151bb058466cc8b807480f1dd68d910b698aafa2bec56ae2431ec4806637',
    'b9e2f54f38e51a478e265d2eca70de8a055f861b96749f0b41e72cf7850abedd',
    '65ae0ff511d09827e9bc8ae93d120d74e1b221622622949c2e75aa6520b0a403',
    'a1f2ba0e0591432713ba655d90a2c4f50db7b43c48c3393d7ae70d054d962bd8',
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

function* previewMarkup(node: PreviewNode): Iterable<string> {
  if (isHtmlPreview(node)) yield node.value ?? '';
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
    const bytes = script.rawText.replace(/\r\n?/g, '\n');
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
  const id = previewId(renderHtmlPreview(markup));
  if (!reviewedHtmlPreviews().has(id)) throw unreviewedPreview(path);
  return id;
}
