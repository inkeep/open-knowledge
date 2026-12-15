import { FileDiff, isHighlighterLoaded, isHighlighterNull } from '@pierre/diffs';
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { pierreShadow } from '@/test-utils/pierre-shadow';
import { sourceDiffFixture } from '@/test-utils/source-diff-worker.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { ActivityPanelDiffView } from './ActivityPanelDiffView';

const BEFORE = 'line one\nline two\noriginal line\nline four\n';
const AFTER = 'line one\nline two\nchanged line\nline four\n';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('StrictMode remounting the diff before the highlighter loads still paints the changed rows', async () => {
  expect(isHighlighterNull()).toBe(true);
  const hydrate = vi.spyOn(FileDiff.prototype, 'hydrate');
  const { container } = render(
    <ActivityPanelDiffView diff={sourceDiffFixture(BEFORE, AFTER)} onRenderFailure={() => {}} />,
    { reactStrictMode: true },
  );
  expect(hydrate).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(isHighlighterLoaded()).toBe(true), { timeout: 10_000 });
  const shadow = await pierreShadow(container);
  expect(
    shadow.querySelector('[data-content] [data-line-type="change-deletion"]')?.textContent,
  ).toContain('original line');
  expect(
    shadow.querySelector('[data-content] [data-line-type="change-addition"]')?.textContent,
  ).toContain('changed line');
});
