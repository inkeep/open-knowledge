import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TextViewer } from './TextViewer';

afterEach(() => {
  cleanup();
});

function highlightedSpans(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.cm-content span[style*="color"]'));
}

const COLD_HIGHLIGHT_TEST_BUDGET_MS = 60_000;
const TEARDOWN_MARGIN_MS = 5_000;

test(
  'every line of a Terraform file is highlighted though the editor has no Terraform language of its own',
  async () => {
    const deadline = performance.now() + COLD_HIGHLIGHT_TEST_BUDGET_MS - TEARDOWN_MARGIN_MS;
    const text = 'resource "aws_s3_bucket" "logs" {\n  bucket = "example-logs"\n}\n';
    const { container } = renderWithI18n(
      <TextViewer loadText={async () => ({ ok: true, text })} fileName="main.tf" extension="tf" />,
    );
    const styledText = () => highlightedSpans(container).map((span) => span.textContent?.trim());

    await waitFor(() => expect(styledText()).toContain('resource'), {
      timeout: deadline - performance.now(),
    });
    expect(styledText()).toContain('bucket');
    expect(styledText()).toContain('"example-logs"');
  },
  COLD_HIGHLIGHT_TEST_BUDGET_MS,
);

test('a plain text file stays unhighlighted', async () => {
  const { container } = renderWithI18n(
    <TextViewer
      loadText={async () => ({ ok: true, text: 'resource "a" {}' })}
      fileName="notes.txt"
      extension="txt"
    />,
  );

  await waitFor(() =>
    expect(container.querySelector('[data-text-viewer-state="loaded"] .cm-content')).not.toBeNull(),
  );
  expect(highlightedSpans(container)).toEqual([]);
});
