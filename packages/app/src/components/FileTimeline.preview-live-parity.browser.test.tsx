import { language } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { cloudAssetContentType, storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import { isTextDocumentName } from '@inkeep/openknowledge-core/constants/upload';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, type Locator, page } from 'vitest/browser';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { brainApiRoute, localApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { assetItem, filePage } from '@/test-utils/file-items.test-helper';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { AssetPreview } from './AssetPreview';
import { FileTimeline } from './FileTimeline';
import { FileVersionPreviewHost } from './FileVersionPreviewHost';
import { PageListProvider } from './PageListContext';
import { TooltipProvider } from './ui/tooltip';

const BRAIN = '0195ca00-0000-7000-8000-000000000001';
const BRAIN_PATH = `/projects/${BRAIN}`;
const ASSET_PATH = `/v1/brains/${BRAIN}/assets/download`;
const CURRENT_HASH = 'a'.repeat(64);
const OLDER_HASH = 'b'.repeat(64);

type ExpectedPreview =
  | { kind: 'text'; syntax?: 'yaml' | 'json' }
  | { kind: 'mermaid'; nodes: readonly string[] }
  | { kind: 'card'; label: string; retry: boolean };

interface DotfileCase {
  readonly name: string;
  readonly presentation: string;
  readonly assetClass: string;
  readonly liveBody: string;
  readonly olderBody: string;
  readonly expected: ExpectedPreview;
}

const DOTFILES: readonly DotfileCase[] = [
  {
    name: '.yaml',
    presentation: 'YAML text',
    assetClass: 'text',
    liveBody: 'name: open\nitems: [one]',
    olderBody: 'name: earlier\nitems: [two]',
    expected: { kind: 'text', syntax: 'yaml' },
  },
  {
    name: '.json',
    presentation: 'JSON text',
    assetClass: 'text',
    liveBody: '{"name":"open","items":[1,2]}',
    olderBody: '{"name":"earlier","items":[3,4]}',
    expected: { kind: 'text', syntax: 'json' },
  },
  {
    name: '.gitignore',
    presentation: 'plain text',
    assetClass: 'text',
    liveBody: 'node_modules',
    olderBody: 'dist',
    expected: { kind: 'text' },
  },
  {
    name: '.mmd',
    presentation: 'a Mermaid diagram',
    assetClass: 'text',
    liveBody: 'graph TD; A[Alpha]-->B[Bravo]',
    olderBody: 'graph LR; A[Alpha]-->B[Bravo]',
    expected: { kind: 'mermaid', nodes: ['Alpha', 'Bravo'] },
  },
  {
    name: '.thumbs',
    presentation: 'a THUMBS card',
    assetClass: 'generic',
    liveBody: '\0new thumbnails',
    olderBody: '\0old thumbnails',
    expected: { kind: 'card', label: 'THUMBS', retry: false },
  },
  {
    name: '.txt',
    presentation: 'a TXT card',
    assetClass: 'generic',
    liveBody: '\0new notes',
    olderBody: '\0old notes',
    expected: { kind: 'card', label: 'TXT', retry: false },
  },
  {
    name: '.mp4',
    presentation: 'an MP4 card after playback fails',
    assetClass: 'mp4',
    liveBody: '\0\0\0\u0014ftypisom\0\0\0\0isom',
    olderBody: '\0\0\0\u0014ftypisom\0\0\0\u0001isom',
    expected: { kind: 'card', label: 'MP4', retry: true },
  },
];

function olderVersionPath(path: string): string {
  return `/v1/brains/${BRAIN}/assets/${assetIdOf(path)}/versions/${versionIdOf('v1')}/download`;
}

function serveBytes(path: string, assetClass: string, liveBody: string, olderBody: string) {
  const contentType = cloudAssetContentType(assetClass);
  return commands.servePathBytes(
    { pathname: ASSET_PATH, contentType, body: liveBody },
    { pathname: olderVersionPath(path), contentType, body: olderBody },
  );
}

async function mountFileWithHistory({ name, assetClass, liveBody, olderBody }: DotfileCase) {
  const path = `settings/${name}`;
  const mediaKind = storedAssetMediaKind({ assetClass, name: path });
  const originalLocation = location.href;
  onTestFinished(async () => {
    history.replaceState(null, '', originalLocation);
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
    await commands.stopServingPathBytes();
  });
  history.replaceState(null, '', `${BRAIN_PATH}/`);
  setBrowserBrainId(BRAIN);

  const listing = filePage([
    assetItem(path, {
      id: assetIdOf(path),
      size: liveBody.length,
      contentType: cloudAssetContentType(assetClass),
      assetClass,
      mediaKind,
      sha256: CURRENT_HASH,
      etag: `"sha256-${CURRENT_HASH}"`,
      updatedAt: '2026-10-02T00:00:00.000Z',
      assetReason: isTextDocumentName(path) ? 'retained_as_asset' : null,
    }),
  ]);

  const olderEntry: AssetVersion = {
    brainId: BRAIN,
    assetId: assetIdOf(path),
    version: versionIdOf('v1'),
    name,
    etag: `"sha256-${OLDER_HASH}"`,
    size: olderBody.length,
    contentType: cloudAssetContentType(assetClass),
    assetClass,
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: '2026-10-01T00:00:00.000Z',
    current: false,
    restoredFrom: null,
  };
  const currentEntry: AssetVersion = {
    ...olderEntry,
    version: versionIdOf('v2'),
    etag: `"sha256-${CURRENT_HASH}"`,
    size: liveBody.length,
    createdAt: '2026-10-02T00:00:00.000Z',
    current: true,
  };

  const network = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const versions = assetVersionsRequest(input);
    if (versions?.kind === 'lookup' && versions.path === path)
      return assetLookupAnswer(versions.path);
    if (versions?.kind === 'list' && versions.assetId === assetIdOf(path))
      return Response.json({ items: [currentEntry, olderEntry], nextCursor: null });
    if (localApiRoute(input) === 'comments/mention-candidates')
      return Response.json({ candidates: [], people: [], peopleComplete: false });
    switch (brainApiRoute(input)) {
      case 'files':
        return Response.json(listing);
      default:
        return network(input, init);
    }
  });
  await serveBytes(path, assetClass, liveBody, olderBody);

  renderWithPersonalSettings(
    <TooltipProvider>
      <PageListProvider>
        <div className="h-96">
          <FileVersionPreviewHost path={path}>
            <AssetPreview assetPath={path} mediaKind={mediaKind} />
          </FileVersionPreviewHost>
        </div>
        <FileTimeline path={path} onScreen />
      </PageListProvider>
    </TooltipProvider>,
  );
}

async function expectPreview(region: Locator, { name, expected }: DotfileCase, body: string) {
  switch (expected.kind) {
    case 'text': {
      const editor = region.getByRole('textbox', { name, exact: true });
      await expect.element(editor).toBeVisible();
      const textbox = editor.element();
      assert(textbox instanceof HTMLElement, 'Text editor did not render an HTML textbox');
      const view =
        EditorView.findFromDOM(textbox) ?? expect.unreachable('Text editor did not mount');
      expect(view.state.doc.toString()).toBe(body);
      expect(view.state.facet(language)?.name).toBe(expected.syntax);
      break;
    }
    case 'mermaid':
      await expect.element(region.getByRole('radio', { name: 'Show diagram' })).toBeChecked();
      for (const node of expected.nodes) {
        await expect.element(region.getByText(node, { exact: true })).toBeVisible();
      }
      break;
    case 'card': {
      await expect.element(region.getByText(expected.label, { exact: true })).toBeVisible();
      await expect.element(region.getByRole('button', { name: 'Download' })).toBeVisible();
      await expect
        .element(region.getByRole('button', { name: 'View as text' }))
        .not.toBeInTheDocument();
      const retry = region.getByRole('button', { name: 'Retry' });
      if (expected.retry) await expect.element(retry).toBeVisible();
      else await expect.element(retry).not.toBeInTheDocument();
      break;
    }
  }
}

describe('live and historical file previews agree for dotfiles', () => {
  test.each(DOTFILES)('$name opens as $presentation in both views', async (file) => {
    await mountFileWithHistory(file);
    await expectPreview(
      page.getByRole('region', { name: file.name, exact: true }),
      file,
      file.liveBody,
    );

    await page
      .getByRole('list', { name: 'Versions' })
      .getByRole('button', { name: /^(?!.*\bCurrent\b).*Uploaded/ })
      .click();

    await expectPreview(page.getByRole('region', { name: /^Version from / }), file, file.olderBody);
  });
});
