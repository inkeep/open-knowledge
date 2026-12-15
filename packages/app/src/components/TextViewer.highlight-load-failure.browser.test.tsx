import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('./shiki-cm-highlight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shiki-cm-highlight')>();
  return {
    ...actual,
    loadShikiHighlight: () => Promise.reject(new Error('the highlighter failed to load')),
  };
});

const { TextViewer } = await import('./TextViewer');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('a Terraform file still shows its text when its highlighter fails to load, and the failure is logged', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { container } = renderWithI18n(
    <TextViewer
      loadText={async () => ({ ok: true, text: 'resource "aws_s3_bucket" "logs" {}\n' })}
      fileName="main.tf"
      extension="tf"
    />,
  );

  await waitFor(() =>
    expect(
      container.querySelector('[data-text-viewer-state="loaded"] .cm-content')?.textContent,
    ).toContain('aws_s3_bucket'),
  );
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('[text-highlight]'),
    expect.objectContaining({ extension: 'tf', language: 'terraform' }),
  );
});
