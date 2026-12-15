import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { filesSettingsFixture } from '@/settings/root/files-settings-fixture.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { EditorFooter } from './EditorFooter';

const stats = { words: 10, chars: 50, tokens: 12 };

afterEach(cleanup);

test('Ask AI is available alongside document and selection statistics when dismissed', async () => {
  const reopen = vi.fn();
  const rendered = renderWithI18n(
    <EditorFooter stats={stats} composerBadge={{ onReopen: reopen }} />,
  );
  const documentStats = page.getByRole('region', { name: 'Document statistics' });
  const ask = documentStats.getByRole('button', { name: 'Ask AI', exact: true });
  await expect.element(documentStats.getByText('10 words', { exact: true })).toBeVisible();
  await ask.click();
  expect(reopen).toHaveBeenCalledOnce();

  rendered.rerender(
    <EditorFooter stats={stats} selectionStats={{ words: 2, chars: 8, tokens: 3 }} />,
  );
  const selection = page.getByRole('region', { name: 'Selection statistics' });
  await expect.element(selection.getByText('Selected', { exact: true })).toBeVisible();
  await expect.element(selection.getByText('2 words', { exact: true })).toBeVisible();
  expect(page.getByRole('button', { name: 'Ask AI', exact: true }).query()).toBeNull();
});

test('a notice alone shows the footer when document counts are disabled', async () => {
  const { Wrapper } = filesSettingsFixture();
  const rendered = renderWithI18n(
    <Wrapper>
      <EditorFooter stats={stats} showStats={false} noticeDocName=".drafts/plan" />
    </Wrapper>,
  );
  const footer = page.getByRole('region', { name: 'Editor status bar' });
  await expect.element(footer.getByRole('button', { name: 'Show hidden files' })).toBeVisible();
  const line = footer.element();
  rendered.rerender(
    <Wrapper>
      <EditorFooter stats={stats} showStats={false} noticeDocName="plan" />
    </Wrapper>,
  );
  await expect.element(footer).not.toBeInTheDocument();
  expect(line.getBoundingClientRect().height).toBe(0);
});
