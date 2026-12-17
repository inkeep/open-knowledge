import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { PageMeta } from '@/components/PageListContext';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let pageList: PageList | null = null;

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, useOptionalPageList: () => pageList };
});

const { LargeFileEditorState } = await import('./LargeFileEditorState');

const OVERSIZE_BYTES = 1_348_789;

function defined<T>(value: T | undefined): T {
  if (value === undefined) expect.unreachable('fixture value failed to parse');
  return value;
}

function listPages(pages: Record<string, string>) {
  const pageMeta = new Map<string, PageMeta>(
    Object.entries(pages).map(([path, docExt]) => [
      path,
      { size: OVERSIZE_BYTES, modified: '2026-12-01T00:00:00.000Z', docExt },
    ]),
  );
  pageList = pageListDouble({ pages: new Set(pageMeta.keys()), pageMeta });
}

function installDesktopBridge(windowKind: 'main' | 'lone-file') {
  const openAsset = vi.fn(async (_relPath: string) => ({ ok: true as const }));
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { platform: 'darwin', windowKind, config: {}, shell: { openAsset } },
  });
  return openAsset;
}

function enterLocalBrain() {
  enterBrain({
    brain: {
      host: 'device',
      brainId: defined(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    server: 'http://127.0.0.1:4321',
  });
}

function renderRefusal(path: string, backNav?: { onNavigateBack: (doc: string) => void }) {
  renderWithI18n(
    <LargeFileEditorState
      documentPath={path}
      size={OVERSIZE_BYTES}
      limit={ASSET_TEXT_MAX_BYTES}
      backNav={backNav && { previousPath: 'small-note.md', ...backNav }}
    />,
  );
}

function openFileButton() {
  return screen.queryByRole('button', { name: 'Open in default app' });
}

afterEach(() => {
  cleanup();
  pageList = null;
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('the File too large screen offers Open in default app where the host opens files in other apps', () => {
  test('a local brain opens the file at the page path, extension included, with its default app', async () => {
    const openAsset = installDesktopBridge('main');
    enterLocalBrain();
    listPages({ 'reports/design-review.mdx': '.mdx' });
    renderRefusal('reports/design-review.mdx');

    await userEvent.click(screen.getByRole('button', { name: 'Open in default app' }));

    await waitFor(() => expect(openAsset).toHaveBeenCalledWith('reports/design-review.mdx'));
  });

  test('a local page named with a doubled suffix opens its own file, not its sibling', async () => {
    const openAsset = installDesktopBridge('main');
    enterLocalBrain();
    listPages({ 'notes/beta.md': '.md', 'notes/beta.md.md': '.md' });
    renderRefusal('notes/beta.md.md');

    await userEvent.click(screen.getByRole('button', { name: 'Open in default app' }));

    await waitFor(() => expect(openAsset).toHaveBeenCalledWith('notes/beta.md.md'));
  });

  test('a local page the listing has not reached yet still opens its own path', async () => {
    const openAsset = installDesktopBridge('main');
    enterLocalBrain();
    listPages({});
    renderRefusal('reports/design-review.mdx');

    await userEvent.click(screen.getByRole('button', { name: 'Open in default app' }));

    await waitFor(() => expect(openAsset).toHaveBeenCalledWith('reports/design-review.mdx'));
  });

  test('Go back keeps focus and both actions work when a previous page exists', async () => {
    const openAsset = installDesktopBridge('main');
    enterLocalBrain();
    listPages({ 'reports/design-review.md': '.md' });
    const onNavigateBack = vi.fn();
    renderRefusal('reports/design-review.md', { onNavigateBack });

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Go back' }));
    await userEvent.click(screen.getByRole('button', { name: 'Open in default app' }));
    await waitFor(() => expect(openAsset).toHaveBeenCalledWith('reports/design-review.md'));
    await userEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(onNavigateBack).toHaveBeenCalledWith('small-note.md');
  });

  test('a lone-file window opens the session file by its exact name', async () => {
    const openAsset = installDesktopBridge('lone-file');
    const path = '/Users/ada/design-review.MD';
    enterLoneFile(
      {
        origin: window.location.origin,
        documentName: 'design-review',
        fileName: 'design-review.MD',
        path,
      },
      await loneFileDigest(path),
    );
    renderRefusal('design-review.MD');

    await userEvent.click(screen.getByRole('button', { name: 'Open in default app' }));

    await waitFor(() => expect(openAsset).toHaveBeenCalledWith('design-review.MD'));
  });

  test('a Cloud brain on the desktop shows no Open in default app', () => {
    const openAsset = installDesktopBridge('main');
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: defined(parseCloudServer('https://cloud.example')), accountId: 'ada' },
        workspaceId: 'workspace',
        brainId: defined(parseCloudBrainId('0195ca00-0000-7000-8000-0000000000d1')),
      },
      name: 'Knowledge',
    });
    listPages({ 'design-review.md': '.md' });
    renderRefusal('design-review.md');

    expect(screen.getByRole('heading', { name: 'File too large to open' })).toBeTruthy();
    expect(openFileButton()).toBeNull();
    expect(openAsset).not.toHaveBeenCalled();
  });

  test('a browser tab shows no Open in default app', () => {
    listPages({ 'design-review.md': '.md' });
    renderWithI18n(
      <LargeFileEditorState
        documentPath="design-review.md"
        size={768 * 1024}
        limit={DOCUMENT_OPEN_BYTE_LIMIT}
      />,
    );

    expect(screen.getByRole('heading', { name: 'File too large to open' })).toBeTruthy();
    expect(openFileButton()).toBeNull();
  });
});

describe('Open in default app reveals the file when the desktop refuses to launch it', () => {
  test('a listed script the desktop will not launch is shown in the file manager instead', async () => {
    const openAsset = vi.fn(async () => ({ ok: false as const, reason: 'extension-blocked' }));
    const revealAsset = vi.fn(async () => ({ ok: true as const }));
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        platform: 'darwin',
        windowKind: 'main',
        config: {},
        shell: { openAsset, revealAsset },
      },
    });
    enterLocalBrain();
    listPages({ 'scripts/run.sh': '' });
    renderRefusal('scripts/run.sh');

    await userEvent.click(screen.getByRole('button', { name: 'Open in default app' }));

    await waitFor(() => expect(revealAsset).toHaveBeenCalledWith('scripts/run.sh'));
    expect(openAsset).toHaveBeenCalledWith('scripts/run.sh');
  });

  test('a bridge call that throws is logged with the file it was for', async () => {
    const failure = new Error('handler went away');
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: {
        platform: 'darwin',
        windowKind: 'main',
        config: {},
        shell: { openAsset: vi.fn(async () => Promise.reject(failure)) },
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    enterLocalBrain();
    listPages({ 'notes/plan.md': '.md' });
    renderRefusal('notes/plan.md');

    await userEvent.click(screen.getByRole('button', { name: 'Open in default app' }));

    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[large-file]'), failure, {
        brainRelPath: 'notes/plan.md',
      }),
    );
    warn.mockRestore();
  });
});
