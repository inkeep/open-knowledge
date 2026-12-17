import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderCommandResult,
  CloudFolderConflictContent,
  CloudFolderConflictShape,
  CloudFolderResolution,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { ConflictEntryWire } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { toast } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');
const { DiffViewBoundary } = await import('./DiffViewBoundary');
const { _resetCloudFolderState } = await import('@/lib/cloud-folder-state');

const CLOUD_SERVER = 'https://ok.example.com';
const BRAIN_ID = '55555555-5555-4555-8555-555555555555';
const BRAIN_URL = cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}
const DOC = 'notes/plan.md';
const FILE = DOC;

interface ContentRead {
  projectUrl: string;
  documentPath: string;
}

const contentReads: ContentRead[] = [];
const resolveCalls: { documentPath: string; resolution: CloudFolderResolution }[] = [];
let contentFor: (read: ContentRead) => CloudFolderConflictContent | null = () => null;
let resolveWith: () => Promise<CloudFolderCommandResult> = async () => ({ ok: true });

function sidesOf(
  shape: CloudFolderConflictShape,
  documentPath: string,
  relPath: string,
): CloudFolderConflictContent {
  return {
    documentPath,
    relPath,
    base: '# Plan\n\n- ship in October\n',
    ours: shape === 'delete-modify' ? '' : '# Plan\n\n- ship in November\n',
    theirs: shape === 'modify-delete' ? '' : '# Plan\n\n- ship in Q4\n',
    reason: 'block-conflict',
    shape,
    revision: 'rev-1',
    stagedChoice: null,
  };
}

function serveShape(shape: CloudFolderConflictShape): void {
  contentFor = ({ documentPath }) => sidesOf(shape, documentPath, documentPath);
}

function installCloudWindow(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: {},
      cloud: {
        getFolderState: async () => null,
        onFolderState: () => () => {},
        folderConflictContent: async (read: ContentRead) => {
          contentReads.push(read);
          return contentFor(read);
        },
        resolveFolderDoc: async (input: {
          documentPath: string;
          resolution: CloudFolderResolution;
        }): Promise<CloudFolderCommandResult> => {
          resolveCalls.push({ documentPath: input.documentPath, resolution: input.resolution });
          return resolveWith();
        },
      },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud notes',
  });
}

function entry(overrides: Partial<ConflictEntryWire> = {}): ConflictEntryWire {
  return {
    file: FILE,
    detectedAt: '2026-11-04T00:00:00.000Z',
    conflict: 'reconcile',
    documentPath: DOC,
    ...overrides,
  };
}

function offeredButtons(): HTMLButtonElement[] {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>('button[data-testid^="conflict-"]'),
  );
}

function footerOf(button: HTMLElement): HTMLElement {
  const footer = button.parentElement?.parentElement;
  if (!footer) throw new Error('the strategy footer has not rendered');
  return footer;
}

function footerHeightVar(): string {
  return document.documentElement.style.getPropertyValue('--conflict-footer-height');
}

function toastsOfType(type: string): Element[] {
  return Array.from(document.querySelectorAll(`[data-slot="notice-card"][data-type="${type}"]`));
}

beforeEach(() => {
  contentReads.length = 0;
  resolveCalls.length = 0;
  contentFor = () => null;
  resolveWith = async () => ({ ok: true });
  installCloudWindow();
});

afterEach(async () => {
  await act(async () => {
    toast.clearAll();
  });
  cleanup();
  _resetCloudFolderState();
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  vi.restoreAllMocks();
});

describe('DiffViewBoundary through the cloud conflict source', () => {
  test("the view reads the conflict's sides once, for its page, when it mounts", async () => {
    serveShape('both-modified');
    render(<DiffViewBoundary documentPath={DOC} conflict={entry()} />);

    await screen.findByRole('region', { name: `Conflict diff for ${FILE}` });
    expect(contentReads).toEqual([{ projectUrl: BRAIN_URL, documentPath: DOC }]);
  });

  test('the sides are read again when the file or its detection time changes, and not on an identical rerender', async () => {
    serveShape('both-modified');
    const raised = entry();
    const { rerender } = render(<DiffViewBoundary documentPath={DOC} conflict={raised} />);
    await waitFor(() => expect(contentReads).toHaveLength(1));

    rerender(<DiffViewBoundary documentPath={DOC} conflict={raised} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(contentReads).toHaveLength(1);

    rerender(
      <DiffViewBoundary
        documentPath={DOC}
        conflict={entry({ detectedAt: '2026-11-04T00:05:00.000Z' })}
      />,
    );
    await waitFor(() => expect(contentReads).toHaveLength(2));

    rerender(
      <DiffViewBoundary
        documentPath="notes/other"
        conflict={entry({ file: 'notes/other.md', documentPath: 'notes/other' })}
      />,
    );
    await waitFor(() => expect(contentReads).toHaveLength(3));
    expect(contentReads.at(-1)).toEqual({ projectUrl: BRAIN_URL, documentPath: 'notes/other' });
  });

  test('mounting announces the swap to the diff view and unmounting announces the swap back', async () => {
    serveShape('both-modified');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events = () =>
      warn.mock.calls.map(([line]) => (typeof line === 'string' ? JSON.parse(line) : null));
    const { unmount } = render(<DiffViewBoundary documentPath={DOC} conflict={entry()} />);

    await waitFor(() =>
      expect(events()).toContainEqual({ event: 'editor-area-swap-to-diffview', 'doc.name': DOC }),
    );
    unmount();
    expect(events()).toContainEqual({ event: 'editor-area-swap-from-diffview', 'doc.name': DOC });
  });

  test('an .mdx conflict loads its sides under its own file name', async () => {
    contentFor = ({ documentPath }) => sidesOf('both-modified', documentPath, documentPath);
    render(
      <DiffViewBoundary
        documentPath="notes/plan.mdx"
        conflict={entry({ documentPath: 'notes/plan.mdx', file: 'notes/plan.mdx' })}
      />,
    );

    expect(
      await screen.findByRole('region', { name: 'Conflict diff for notes/plan.mdx' }),
    ).toBeTruthy();
    expect(screen.queryByText(/Couldn't load conflict content/)).toBeNull();
  });

  test('sides that cannot be read leave a readable fallback that offers no resolution', async () => {
    contentFor = () => null;
    const documentPath = `notes/${'longname'.repeat(16)}plan.md`;
    const file = documentPath;
    const view = render(
      <div style={{ width: 320 }}>
        <DiffViewBoundary documentPath={documentPath} conflict={entry({ documentPath, file })} />
      </div>,
    );
    const pane = view.container.firstElementChild;
    if (!(pane instanceof HTMLElement)) throw new Error('Missing conflict pane');
    const fallback = await screen.findByText(
      (_, element) =>
        element?.querySelector(':scope > code')?.textContent === file &&
        element.textContent ===
          `Couldn't load conflict content for ${file}. Try reloading the page.`,
    );
    expect(fallback).toBeVisible();
    expect(pane.clientWidth).toBe(320);
    expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth);
    expect(offeredButtons()).toEqual([]);
    expect(resolveCalls).toEqual([]);
  });

  test.each([
    [
      'delete-modify',
      'conflict-keep-deleted',
      /You deleted notes\/plan\.md locally, but it was modified upstream\./,
    ],
    [
      'modify-delete',
      'conflict-keep-mine',
      /You modified notes\/plan\.md locally, but it was deleted upstream\./,
    ],
  ] as const)(
    'a %s conflict explains itself above its choices and publishes its footer height until it unmounts',
    async (shape, firstChoice, explanation) => {
      serveShape(shape);
      const { unmount } = render(<DiffViewBoundary documentPath={DOC} conflict={entry()} />);

      const choice = await screen.findByTestId(firstChoice);
      const footer = footerOf(choice);
      expect(footer.querySelector('p')?.textContent).toMatch(explanation);
      expect(offeredButtons().every((button) => footer.contains(button))).toBe(true);
      await waitFor(() => expect(footerHeightVar()).toBe(`${footer.offsetHeight}px`));
      expect(footer.offsetHeight).toBeGreaterThan(0);

      unmount();
      expect(footerHeightVar()).toBe('');
    },
  );

  test('the choices disable while a resolve is in flight and come back once it succeeds without unmounting', async () => {
    serveShape('delete-modify');
    const { promise: answered, resolve: answer } =
      Promise.withResolvers<CloudFolderCommandResult>();
    resolveWith = () => answered;
    render(<DiffViewBoundary documentPath={DOC} conflict={entry()} />);

    const keepDeleted = await screen.findByTestId<HTMLButtonElement>('conflict-keep-deleted');
    const restore = screen.getByTestId<HTMLButtonElement>('conflict-use-theirs');
    expect([keepDeleted.disabled, restore.disabled]).toEqual([false, false]);

    await userEvent.click(keepDeleted);
    await waitFor(() => expect([keepDeleted.disabled, restore.disabled]).toEqual([true, true]));

    await act(async () => answer({ ok: true }));
    await waitFor(() => expect([keepDeleted.disabled, restore.disabled]).toEqual([false, false]));
    expect(screen.getByTestId('conflict-keep-deleted')).toBe(keepDeleted);
  });

  test('Apply sends the merged text to the folder host once, however often it is pressed', async () => {
    serveShape('both-modified');
    const { promise: answered, resolve: answer } =
      Promise.withResolvers<CloudFolderCommandResult>();
    resolveWith = () => answered;
    render(<DiffViewBoundary documentPath={DOC} conflict={entry()} />);

    await userEvent.click(
      await screen.findByRole('button', { name: "Use this computer's change for conflict 1" }),
    );
    const apply = await screen.findByRole('button', { name: 'Apply changes' });
    await userEvent.click(apply);
    apply.click();
    await act(async () => {});

    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0]?.resolution.strategy).toBe('content');
    await act(async () => answer({ ok: true }));
  });

  test('a choice the folder host finds already settled reports that no conflict is tracked, never a success', async () => {
    serveShape('modify-delete');
    resolveWith = async () => ({ ok: false, reason: 'not-stuck', message: 'not stuck' });
    render(
      <>
        <DiffViewBoundary documentPath={DOC} conflict={entry()} />
        <BaseToaster />
      </>,
    );

    await userEvent.click(await screen.findByTestId('conflict-keep-mine'));

    await waitFor(() => expect(toastsOfType('info')).toHaveLength(1));
    expect(toastsOfType('info')[0]?.textContent).toContain('No conflict is tracked for this path.');
    expect(toastsOfType('info')[0]?.textContent).toContain(FILE);
    expect([
      ...toastsOfType('warning'),
      ...toastsOfType('error'),
      ...toastsOfType('success'),
    ]).toEqual([]);
  });

  test('merged text the folder host finds already settled warns to check the page before redoing the edit', async () => {
    serveShape('both-modified');
    resolveWith = async () => ({ ok: false, reason: 'not-stuck', message: 'not stuck' });
    render(
      <>
        <DiffViewBoundary documentPath={DOC} conflict={entry()} />
        <BaseToaster />
      </>,
    );

    await userEvent.click(
      await screen.findByRole('button', { name: "Use this computer's change for conflict 1" }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Apply changes' }));

    expect(resolveCalls[0]?.resolution).toMatchObject({ strategy: 'content' });
    await waitFor(() => expect(toastsOfType('warning')).toHaveLength(1));
    const notice = toastsOfType('warning')[0]?.textContent ?? '';
    expect(notice).toContain('No conflict is tracked for this path.');
    expect(notice).toContain(FILE);
    expect(notice).toContain("check the document's current content before redoing your edit");
    expect([...toastsOfType('info'), ...toastsOfType('error'), ...toastsOfType('success')]).toEqual(
      [],
    );
  });
});
