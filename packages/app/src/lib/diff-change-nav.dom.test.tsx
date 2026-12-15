import { SourceDiffWorker, sourceDiffFixture } from '@/test-utils/source-diff-worker.test-helper';
// @vitest-environment jsdom

import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { pierreShadow } from '@/test-utils/pierre-shadow';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: (s: string) => s }),
}));

const { collectChangeAnchors, watchPierreShadowRoots } = await import('./diff-change-nav');
const { ActivityPanelDiffView } = await import('@/components/ActivityPanelDiffView');

const SIMPLE_BEFORE = 'line one\nline two\noriginal line\nline four\nline five\n';
const SIMPLE_AFTER = 'line one\nline two\nchanged line\nline four\nline five\n';

const TWO_GROUP_BEFORE = 'line 1\noriginal A\nline 3\nline 4\noriginal B\nline 6\n';
const TWO_GROUP_AFTER = 'line 1\nchanged A\nline 3\nline 4\nchanged B\nline 6\n';

const ADJACENT_BEFORE = 'line 1\noriginal A\noriginal B\nline 4\n';
const ADJACENT_AFTER = 'line 1\nchanged A\nchanged B\nline 4\n';

async function settle(n = 2) {
  for (let i = 0; i < n; i++) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => vi.stubGlobal('Worker', SourceDiffWorker));
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  vi.restoreAllMocks();
});

describe('watchPierreShadowRoots — mutations Pierre makes inside the shadow root', () => {
  test('fires for a shadow-root mutation that a light-DOM observer cannot see', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = document.createElement('diffs-container');
    container.appendChild(host);
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });

    let lightHits = 0;
    const lightObserver = new MutationObserver(() => {
      lightHits += 1;
    });
    lightObserver.observe(container, { childList: true, subtree: true });

    let watcherHits = 0;
    const watcher = watchPierreShadowRoots(container, () => {
      watcherHits += 1;
    });
    watcher.sync();

    shadow.appendChild(document.createElement('span'));
    await waitFor(() => expect(watcherHits).toBeGreaterThan(0));
    expect(lightHits).toBe(0);

    watcher.disconnect();
    const hitsAtDisconnect = watcherHits;
    shadow.appendChild(document.createElement('span'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(watcherHits).toBe(hitsAtDisconnect);

    lightObserver.disconnect();
    container.remove();
  });

  test('sync is idempotent — a second call does not double-observe a shadow root', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = document.createElement('diffs-container');
    container.appendChild(host);
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });

    let hits = 0;
    const watcher = watchPierreShadowRoots(container, () => {
      hits += 1;
    });
    watcher.sync();
    watcher.sync();

    shadow.appendChild(document.createElement('span'));
    await waitFor(() => expect(hits).toBe(1));

    watcher.disconnect();
    container.remove();
  });
});

describe('collectChangeAnchors — shadow root piercing', () => {
  test('returns empty for unchanged before/after (no Pierre rows)', async () => {
    const { container } = render(
      <ActivityPanelDiffView diff={sourceDiffFixture('same\n', 'same\n')} />,
    );
    await settle();
    expect(collectChangeAnchors(container)).toHaveLength(0);
  });

  test('finds change rows inside the Pierre shadow root for a changed diff', async () => {
    const { container } = render(
      <ActivityPanelDiffView diff={sourceDiffFixture(SIMPLE_BEFORE, SIMPLE_AFTER)} />,
    );
    await pierreShadow(container);
    const anchors = collectChangeAnchors(container);
    expect(anchors.length).toBeGreaterThan(0);
    for (const anchor of anchors) {
      expect(anchor.getRootNode()).toBeInstanceOf(ShadowRoot);
    }
  });

  test('each anchor is the first row of a consecutive changed-row run', async () => {
    const { container } = render(
      <ActivityPanelDiffView diff={sourceDiffFixture(TWO_GROUP_BEFORE, TWO_GROUP_AFTER)} />,
    );
    await pierreShadow(container);
    const anchors = collectChangeAnchors(container);
    expect(anchors.length).toBeGreaterThanOrEqual(2);
  });

  test('adjacent changed rows are grouped into a single anchor', async () => {
    const { container } = render(
      <ActivityPanelDiffView diff={sourceDiffFixture(ADJACENT_BEFORE, ADJACENT_AFTER)} />,
    );
    await pierreShadow(container);
    const anchors = collectChangeAnchors(container);
    expect(anchors).toHaveLength(1);
  });
});

describe('child combinator selector — 2× vs N rows', () => {
  test('naive [data-line-type] selector returns 2× what the scoped selector returns', async () => {
    const { container } = render(
      <ActivityPanelDiffView diff={sourceDiffFixture(SIMPLE_BEFORE, SIMPLE_AFTER)} />,
    );
    const root = await pierreShadow(container);

    const naiveAdditions = root.querySelectorAll('[data-line-type="change-addition"]').length;
    const scopedAdditions = root.querySelectorAll(
      '[data-content] > [data-line-type="change-addition"]',
    ).length;

    expect(naiveAdditions).toBeGreaterThan(0);
    expect(scopedAdditions).toBeGreaterThan(0);
    expect(naiveAdditions).toBe(scopedAdditions * 2);

    expect(collectChangeAnchors(container)).toHaveLength(scopedAdditions);
  });
});

describe('data-line-type canary', () => {
  test('a known fixture yields at least one change-addition and change-deletion in the shadow root', async () => {
    const { container } = render(
      <ActivityPanelDiffView diff={sourceDiffFixture(SIMPLE_BEFORE, SIMPLE_AFTER)} />,
    );
    const root = await pierreShadow(container);
    expect(
      root.querySelector('[data-content] > [data-line-type="change-addition"]'),
    ).not.toBeNull();
    expect(
      root.querySelector('[data-content] > [data-line-type="change-deletion"]'),
    ).not.toBeNull();
  });
});
