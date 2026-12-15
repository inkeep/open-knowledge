import { act, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  noteSettledAssetUploads,
  noteUploadedAssetLinks,
  resetArrivingAssetLinks,
} from '@/lib/arriving-asset-links';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { File as FileRow } from './File';

let host: DesktopCloudHost | null = null;

afterEach(() => {
  host?.uninstall();
  host = null;
  applyTheme('light');
  resetArrivingAssetLinks();
});

function PageNode({ selected, children }: { selected: boolean; children: ReactNode }) {
  return (
    <div className="ProseMirror bg-background p-4 text-foreground">
      <div
        className="jsx-component-wrapper"
        data-component-type="wikiembedfile"
        data-selected={selected ? 'true' : undefined}
      >
        {children}
      </div>
    </div>
  );
}

function sizeTextChecked(checked: readonly string[]): boolean {
  return checked.some((html) => html.includes('ok-file-size') && html.includes('2 KB'));
}

describe('a file row on the page', () => {
  test.each(THEMES)(
    'a pending file the user selected keeps its size readable at AA contrast in the %s theme',
    async (theme) => {
      applyTheme(theme);
      host = installDesktopCloudHost({ bound: false });
      host.seed([
        {
          kind: 'status',
          relPath: 'docs/report.pdf',
          root: 'staging',
          status: { kind: 'waiting-for-connection' },
        },
      ]);
      renderWithI18n(
        <PageNode selected>
          <FileRow src="/docs/report.pdf" name="report.pdf" size="2 KB" />
        </PageNode>,
      );
      const row = await screen.findByTestId('asset-pending-file');

      const report = await colorContrastOf(row);

      expect(sizeTextChecked(report.checked)).toBe(true);
      expect(report.failing).toEqual([]);
      expect(report.undetermined).toEqual([]);
    },
  );

  test.each(THEMES)(
    'an uploaded file the user selected keeps its size readable at AA contrast in the %s theme',
    async (theme) => {
      applyTheme(theme);
      renderWithI18n(
        <PageNode selected>
          <FileRow src="/docs/report.pdf" name="report.pdf" size="2 KB" />
        </PageNode>,
      );
      const row = await screen.findByRole('link', { name: /report\.pdf/ });

      const report = await colorContrastOf(row);

      expect(sizeTextChecked(report.checked)).toBe(true);
      expect(report.failing).toEqual([]);
      expect(report.undetermined).toEqual([]);
    },
  );

  test.each(THEMES)(
    'an uploaded file under the pointer keeps its size readable at AA contrast in the %s theme',
    async (theme) => {
      applyTheme(theme);
      renderWithI18n(
        <PageNode selected={false}>
          <FileRow src="/docs/report.pdf" name="report.pdf" size="2 KB" />
        </PageNode>,
      );
      const row = await screen.findByRole('link', { name: /report\.pdf/ });
      await userEvent.hover(row);
      await waitFor(() => expect(row.matches(':hover')).toBe(true));
      await Promise.all(row.getAnimations({ subtree: true }).map((motion) => motion.finished));

      const report = await colorContrastOf(row);

      expect(sizeTextChecked(report.checked)).toBe(true);
      expect(report.failing).toEqual([]);
      expect(report.undetermined).toEqual([]);
    },
  );
});

describe('a wiki file row whose file the listing lacks', () => {
  test.each(THEMES)(
    'a file that is not found stays readable at AA contrast, selected or not, in the %s theme',
    async (theme) => {
      applyTheme(theme);
      for (const selected of [false, true]) {
        const view = renderWithI18n(
          <PageNode selected={selected}>
            <FileRow src="report.pdf" targetState="missing" />
          </PageNode>,
        );
        const row = (await screen.findByText('File not found')).parentElement;
        if (row === null) throw new Error('the not-found label has no row');

        const report = await colorContrastOf(row);

        expect(report.checked.some((html) => html.includes('report.pdf'))).toBe(true);
        expect(report.failing).toEqual([]);
        expect(report.undetermined).toEqual([]);
        view.unmount();
      }
    },
  );

  test.each(THEMES)(
    'a selected file waiting for the file list stays readable at AA contrast in the %s theme',
    async (theme) => {
      applyTheme(theme);
      renderWithI18n(
        <PageNode selected>
          <FileRow src="report.pdf" targetState="awaiting-listing" />
        </PageNode>,
      );
      const row = (await screen.findByRole('status', { name: 'Loading report.pdf' })).parentElement;
      if (row === null) throw new Error('the loading indicator has no row');

      const report = await colorContrastOf(row);

      expect(report.checked.some((html) => html.includes('report.pdf'))).toBe(true);
      expect(report.failing).toEqual([]);
      expect(report.undetermined).toEqual([]);
    },
  );

  test('in a local brain, a file this window just uploaded is not shown as not found', async () => {
    expect(isCloudBrain()).toBe(false);
    renderWithI18n(
      <PageNode selected={false}>
        <FileRow src="/assets/report.pdf" name="report.pdf" targetState="missing" />
      </PageNode>,
    );
    expect(await screen.findByText('File not found')).toBeVisible();

    act(() => noteUploadedAssetLinks(['assets/report.pdf']));

    expect(await screen.findByRole('link', { name: /report\.pdf/ })).toBeVisible();
    expect(screen.queryByText('File not found')).toBeNull();
  });

  test('a file this window just finished uploading is not shown as not found', async () => {
    const runnerUrl = window.location.href;
    window.history.replaceState(null, '', '/projects/p1/');
    try {
      renderWithI18n(
        <PageNode selected={false}>
          <FileRow src="/assets/report.pdf" name="report.pdf" targetState="missing" />
        </PageNode>,
      );
      expect(await screen.findByText('File not found')).toBeVisible();

      act(() => noteSettledAssetUploads(['assets/report.pdf'], 'assets/report.pdf'));

      expect(await screen.findByRole('link', { name: /report\.pdf/ })).toBeVisible();
      expect(screen.queryByText('File not found')).toBeNull();
    } finally {
      window.history.replaceState(null, '', runnerUrl);
    }
  });
});
