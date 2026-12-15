import { versionedAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { screen } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { PreviewImage } from '@/components/AssetPreview';
import type { AssetVersion } from '@/editor/components/asset-upload-view';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const SRC = '/__ok-test-unserved-asset__/rebound.png';
const READ_KEY = 'rebound.png:listed';
const MOVED_AWAY = '"sha256-moved-away"';
const NOW_AT_PATH = '"sha256-now-at-path"';

function known(version: string): AssetVersion {
  return { kind: 'known', version };
}

function requestedImageSources(container: HTMLElement): string[] {
  const seen: string[] = [];
  const record = (node: Node) => {
    if (!(node instanceof HTMLElement)) return;
    const images = node instanceof HTMLImageElement ? [node] : node.querySelectorAll('img');
    for (const image of images) {
      const src = image.getAttribute('src');
      if (src !== null) seen.push(src);
    }
  };
  record(container);
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') record(mutation.target);
      for (const node of mutation.addedNodes) record(node);
    }
  });
  observer.observe(container, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['src'],
  });
  onTestFinished(() => observer.disconnect());
  return seen;
}

function viewer(version: AssetVersion) {
  return (
    <PreviewImage
      src={SRC}
      version={version}
      alt="rebound.png"
      readKey={READ_KEY}
      unavailable={() => <p data-testid="viewer-gave-up">gave up</p>}
    />
  );
}

test('a viewer that gave up on the file at its path loads the file a new listing puts at that path', async () => {
  const { container, rerender } = renderWithI18n(<div data-testid="viewer-root" />);
  const root = screen.getByTestId('viewer-root');
  const seen = requestedImageSources(root);
  rerender(<div data-testid="viewer-root">{viewer(known(MOVED_AWAY))}</div>);

  await screen.findByTestId('viewer-gave-up', {}, { timeout: 10_000 });
  expect(seen).toContain(versionedAssetHref(SRC, MOVED_AWAY));
  expect(container.querySelector('img')).toBeNull();

  rerender(<div data-testid="viewer-root">{viewer(known(NOW_AT_PATH))}</div>);

  await expect.poll(() => seen).toContain(versionedAssetHref(SRC, NOW_AT_PATH));
});
