import {
  DismissDocNoticeRequestSchema,
  type DocNoticeListed,
  type DocNoticeWire,
} from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { DocNoticesProvider } from '@/hooks/use-doc-notices';
import { switchBrainScope } from '@/lib/brain-scope';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocChangeNotice } from './DocChangeNotice';

const AT = '2026-10-20T12:00:00.000Z';
const NO_BLOCKS = { duplicated: 0, restoredDeletedHere: 0, restoredDeletedOutside: 0 };

function bothKept(id: string, documentPath: string, kept = { ...NO_BLOCKS, duplicated: 1 }) {
  return {
    id,
    path: documentPath,
    file: documentPath,
    kind: 'both_kept',
    kept,
    createdAt: AT,
    lastAt: AT,
    events: 1,
  } satisfies DocNoticeWire;
}

function backedUp(id: string, documentPath: string, backup: string) {
  return {
    id,
    path: documentPath,
    file: documentPath,
    kind: 'moved_to_backup',
    side: 'theirs',
    reason: 'check_failed',
    backup,
    createdAt: AT,
    lastAt: AT,
    events: 1,
  } satisfies DocNoticeWire;
}

beforeAll(async () => {
  await import('@inkeep/openknowledge-core/local-api');
});

let serverNotices: (
  | Exclude<DocNoticeListed, { kind: 'unknown' }>
  | { kind: 'pending'; path: string; id: string }
)[] = [];
let dismissBodies: unknown[] = [];

beforeEach(() => {
  serverNotices = [];
  dismissBodies = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), window.location.href);
      if (pathname === '/v1/local/doc-notices/dismiss') {
        const body = DismissDocNoticeRequestSchema.parse(JSON.parse(String(init?.body)));
        dismissBodies.push(body);
        const before = serverNotices.length;
        serverNotices = serverNotices.filter(
          (notice) => notice.id !== body.id || notice.path !== body.path,
        );
        return Response.json({ dismissed: before !== serverNotices.length });
      }
      if (pathname === '/v1/local/doc-notices')
        return Response.json({ items: serverNotices, nextCursor: null });
      return new Response(null, { status: 404 });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});

function renderNotice(documentPath: string) {
  return renderWithI18n(
    <SingleFileModeProvider>
      <DocNoticesProvider>
        <div data-editor-region="" tabIndex={-1} data-testid="editor-region">
          <DocChangeNotice documentPath={documentPath} />
        </div>
      </DocNoticesProvider>
    </SingleFileModeProvider>,
  );
}

async function findNotice(): Promise<HTMLElement> {
  return screen.findByRole('region', { name: 'File change notice' });
}

describe('DocChangeNotice', () => {
  test('opens a cached unfamiliar notice with an empty status region before announcing it', async () => {
    serverNotices = [
      bothKept('n-loaded', 'notes.md'),
      { kind: 'pending', id: 'n-cached', path: 'plan.md' },
      { kind: 'pending', id: 'n-next', path: 'draft.md' },
    ];
    const view = renderWithI18n(
      <DocNoticesProvider>
        <DocChangeNotice documentPath="notes.md" />
      </DocNoticesProvider>,
    );
    await findNotice();
    for (const documentPath of ['plan.md', 'draft.md', 'clear.md']) {
      let initialText: string | null | undefined;
      view.rerender(
        <DocNoticesProvider>
          <div
            ref={(node) => {
              if (node) initialText = within(node).getByRole('status').textContent;
            }}
          >
            <DocChangeNotice documentPath={documentPath} />
          </div>
        </DocNoticesProvider>,
      );
      expect(initialText, documentPath).toBe('');
      await waitFor(() =>
        expect(screen.getByRole('status').textContent).toBe(
          documentPath === 'clear.md' ? '' : 'Update OpenKnowledge to read a file change notice.',
        ),
      );
    }
  });

  test('a future notice stays visible without a dismiss action beside a known notice', async () => {
    serverNotices = [
      bothKept('n-both', 'notes.md'),
      { kind: 'pending', id: 'n-new', path: 'notes.md' },
    ];
    renderNotice('notes.md');
    const status = screen.getByRole('status');
    expect((await findNotice()).textContent).toContain('Both versions were kept');
    await waitFor(() =>
      expect(status.textContent).toContain('Update OpenKnowledge to read a file change notice.'),
    );
    const dismiss = screen.getByRole('button', { name: 'Dismiss notice' });
    fireEvent.click(dismiss);
    await waitFor(() => expect(dismissBodies).toEqual([{ id: 'n-both', path: 'notes.md' }]));
    expect(screen.getByTestId('doc-change-notice-unknown')).toBeVisible();
  });

  test('a both-kept merge shows a notice naming the file, with no choice between versions', async () => {
    serverNotices = [bothKept('n-both', 'notes.md')];
    renderNotice('notes.md');

    const notice = await findNotice();
    expect(notice.textContent).toContain('Both versions were kept in notes.md.');
    expect(notice.textContent).toContain('the outside version is directly under this one');
    expect(
      within(notice)
        .getAllByRole('button')
        .map((button) => button.textContent || button.getAttribute('aria-label')),
    ).toEqual(['Dismiss notice']);
  });

  test('each case says what happened in its own words', async () => {
    const settingsBackup = '~/.openknowledge/edit-backups/discarded/config.yml/2026-10-21.yml';
    const cases: Array<{ notice: DocNoticeWire; says: string }> = [
      {
        notice: bothKept('n-restored', 'folder/plan.md', { ...NO_BLOCKS, restoredDeletedHere: 1 }),
        says: 'A deletion in plan.md was undone because the same text was changed on the other side.',
      },
      {
        notice: {
          ...backedUp('n-settings-applied', '.openknowledge/config.yml', settingsBackup),
          side: 'ours',
          reason: 'outside_settings_applied',
        },
        says: `Settings in config.yml changed outside OpenKnowledge and now apply. A copy of the change you were making was saved to ${settingsBackup}.`,
      },
      {
        notice: {
          ...backedUp('n-settings-invalid', '.openknowledge/local/config.yml', settingsBackup),
          reason: 'outside_settings_invalid',
        },
        says: `An outside change to config.yml was not valid settings, so your settings stayed. A copy of the outside version was saved to ${settingsBackup}.`,
      },
    ];
    for (const { notice, says } of cases) {
      serverNotices = [notice];
      renderNotice(notice.path);
      expect((await findNotice()).textContent).toContain(says);
      cleanup();
    }
  });

  test('a version kept in the backup folder, and a save that is held, say where the version went or why nothing was saved', async () => {
    const backup =
      '~/.openknowledge/edit-backups/discarded/folder__flow.mmd/2026-10-21T10-00-00-000Z.mmd';
    const common = {
      path: 'folder/flow.mmd',
      file: 'folder/flow.mmd',
      createdAt: AT,
      lastAt: AT,
      events: 1,
    };
    const cases: Array<{ notice: DocNoticeWire; says: string }> = [
      {
        notice: {
          ...common,
          id: 'n-backup',
          kind: 'moved_to_backup',
          side: 'theirs',
          reason: 'no_merge_engine',
          backup,
        },
        says: `An outside change to flow.mmd could not be merged, so this version stayed. The outside version was saved to ${backup}.`,
      },
      ...(['too_large', 'conflict_markers', 'no_base'] as const).map((reason) => ({
        notice: {
          ...common,
          id: `n-backup-${reason}`,
          kind: 'moved_to_backup' as const,
          side: 'theirs' as const,
          reason,
          backup,
        },
        says: `An outside change to flow.mmd could not be merged, so this version stayed. The outside version was saved to ${backup}.`,
      })),
      {
        notice: { ...common, id: 'n-held-none', kind: 'save_held', cause: 'no_history_or_backup' },
        says: 'flow.mmd was not saved. It changed outside OpenKnowledge, and that version could not be kept in the backup folder, so the file was not written over. Your edits stay here, and saving is tried again.',
      },
      {
        notice: { ...common, id: 'n-held-busy', kind: 'save_held', cause: 'keeps_changing' },
        says: 'flow.mmd was not saved because it kept changing outside OpenKnowledge. Your edits stay here, and saving is tried again.',
      },
      {
        notice: { ...common, id: 'n-held-bytes', kind: 'save_held', cause: 'not_utf8' },
        says: 'flow.mmd was not saved because it changed outside OpenKnowledge to content that is not UTF-8 text, so the file was not written over. Your edits stay here, and saving is tried again when the file changes.',
      },
    ];
    for (const { notice, says } of cases) {
      serverNotices = [notice];
      renderNotice('folder/flow.mmd');
      const shown = await findNotice();
      expect(shown.textContent).toContain(says);
      cleanup();
    }
  });

  test('a backup whose side or reason this app does not know says only where the version went', async () => {
    const backup = '~/.openknowledge/edit-backups/discarded/notes.md/2026-10-21.md';
    const cases: typeof serverNotices = [
      { ...backedUp('n-unknown-side', 'notes.md', backup), side: 'both' },
      { ...backedUp('n-unknown-reason', 'notes.md', backup), reason: 'merge-timeout' },
    ];
    for (const notice of cases) {
      serverNotices = [notice];
      renderNotice('notes.md');
      const shown = (await findNotice()).textContent;
      expect(shown).toContain(`A version of notes.md was saved to ${backup}.`);
      expect(shown).not.toContain('outside');
      cleanup();
    }
  });

  test('a document with no notice shows nothing but keeps an empty status region ready', async () => {
    serverNotices = [bothKept('n-other', 'other.md')];
    renderNotice('notes.md');

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    expect(screen.queryByRole('region', { name: 'File change notice' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  test('Dismiss removes the notice, leaves nothing of it in the status region, and tells the server which notice it was', async () => {
    serverNotices = [bothKept('n-dismiss', 'notes.md')];
    renderNotice('notes.md');
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain('Both versions were kept'),
    );

    fireEvent.click(within(await findNotice()).getByRole('button', { name: 'Dismiss notice' }));

    expect(screen.queryByRole('region', { name: 'File change notice' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
    await waitFor(() => expect(dismissBodies).toEqual([{ path: 'notes.md', id: 'n-dismiss' }]));
  });

  test('Escape inside the notice dismisses it and puts focus back on the editor, not the page', async () => {
    serverNotices = [bothKept('n-escape', 'notes.md')];
    renderNotice('notes.md');
    const dismiss = within(await findNotice()).getByRole('button', { name: 'Dismiss notice' });
    dismiss.focus();

    fireEvent.keyDown(dismiss, { key: 'Escape' });

    expect(screen.queryByRole('region', { name: 'File change notice' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('editor-region')));
  });

  test('a notice for an .mdx document names the .mdx file', async () => {
    serverNotices = [bothKept('n-mdx', 'guides/intro.mdx')];
    renderNotice('guides/intro.mdx');

    expect((await findNotice()).textContent).toContain('Both versions were kept in intro.mdx.');
  });

  test('a notice is announced once; an update to it is not announced again, a new notice is', async () => {
    serverNotices = [bothKept('n-announce', 'notes.md')];
    renderNotice('notes.md');
    const status = screen.getByRole('status');
    await waitFor(() =>
      expect(status.textContent).toContain('Both versions were kept in notes.md.'),
    );

    serverNotices = [
      {
        ...bothKept('n-announce', 'notes.md', { ...NO_BLOCKS, restoredDeletedHere: 1 }),
        events: 2,
      },
    ];
    act(() => emitDocumentsChanged(['sync-status']));
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'File change notice' }).textContent).toContain(
        'was undone',
      ),
    );
    expect(status.textContent).toContain('Both versions were kept in notes.md.');

    serverNotices = [
      bothKept('n-announce-next', 'notes.md', { ...NO_BLOCKS, restoredDeletedHere: 1 }),
    ];
    act(() => emitDocumentsChanged(['sync-status']));
    await waitFor(() => expect(status.textContent).toContain('was undone'));
  });

  test('coming back to a document whose notice was already announced does not announce it again', async () => {
    serverNotices = [bothKept('n-first', 'notes.md'), bothKept('n-second', 'plan.md')];
    const view = renderWithI18n(
      <DocNoticesProvider>
        <DocChangeNotice documentPath="notes.md" />
      </DocNoticesProvider>,
    );
    const status = screen.getByRole('status');
    await waitFor(() =>
      expect(status.textContent).toContain('Both versions were kept in notes.md.'),
    );

    for (const documentPath of ['plan.md', 'notes.md']) {
      view.rerender(
        <DocNoticesProvider>
          <DocChangeNotice documentPath={documentPath} />
        </DocNoticesProvider>,
      );
      await findNotice();
    }

    expect(status.textContent).not.toContain('Both versions were kept in notes.md.');
  });

  test('a held save shows above a both-kept notice on the same document, and each dismisses on its own', async () => {
    serverNotices = [
      {
        id: 'n-kept',
        path: 'notes.md',
        file: 'notes.md',
        kind: 'both_kept',
        kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
        createdAt: AT,
        lastAt: AT,
        events: 1,
      },
      {
        id: 'n-held',
        path: 'notes.md',
        file: 'notes.md',
        kind: 'save_held',
        cause: 'unreadable',
        createdAt: AT,
        lastAt: AT,
        events: 1,
      },
    ];
    renderWithI18n(
      <SingleFileModeProvider>
        <DocNoticesProvider>
          <div data-editor-region="" tabIndex={-1}>
            <DocChangeNotice documentPath="notes.md" />
          </div>
        </DocNoticesProvider>
      </SingleFileModeProvider>,
    );

    await waitFor(() =>
      expect(screen.getAllByRole('region', { name: 'File change notice' })).toHaveLength(2),
    );
    const [held, kept] = screen.getAllByRole('region', { name: 'File change notice' });
    expect(held?.textContent).toContain(
      'notes.md was not saved because it could not be read to compare it with outside changes, so the file was not written over.',
    );
    expect(kept?.textContent).toContain('Both versions were kept in notes.md.');
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        'notes.md was not saved because it could not be read to compare it with outside changes, so the file was not written over. Your edits stay here, and saving is tried again. Both versions were kept in notes.md. It changed outside OpenKnowledge in the same place as here, so the outside version is directly under this one.',
      ),
    );

    fireEvent.click(within(held as HTMLElement).getByRole('button', { name: 'Dismiss notice' }));

    await waitFor(() => expect(dismissBodies).toEqual([{ path: 'notes.md', id: 'n-held' }]));
    expect(screen.getAllByRole('region', { name: 'File change notice' })).toHaveLength(1);
    expect(screen.getByRole('region', { name: 'File change notice' }).textContent).toContain(
      'Both versions were kept in notes.md.',
    );
  });

  test("a skill's notice names the skill file and says where a refused outside version was saved", async () => {
    const skill = '__extskill__/demo';
    const file = '~/.claude/skills/demo/SKILL.md';
    const skillBackup = '~/.openknowledge/edit-backups/discarded/demo__SKILL.md/2026-10-21.md';
    const common = { path: skill, file, createdAt: AT, lastAt: AT, events: 1 };
    const cases: Array<{ notice: DocNoticeWire; says: string }> = [
      {
        notice: {
          ...common,
          id: 'n-skill-both',
          kind: 'both_kept',
          kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
        },
        says: 'Both versions were kept in SKILL.md.',
      },
      {
        notice: {
          ...common,
          id: 'n-skill-restored',
          kind: 'both_kept',
          kept: { duplicated: 0, restoredDeletedHere: 1, restoredDeletedOutside: 0 },
        },
        says: 'A deletion in SKILL.md was undone because the same text was changed on the other side.',
      },
      {
        notice: {
          ...common,
          id: 'n-skill-theirs',
          kind: 'moved_to_backup',
          side: 'theirs',
          reason: 'check_failed',
          backup: skillBackup,
        },
        says: `An outside change to SKILL.md could not be merged, so this version stayed. The outside version was saved to ${skillBackup}.`,
      },
    ];
    for (const { notice, says } of cases) {
      serverNotices = [notice];
      renderWithI18n(
        <SingleFileModeProvider>
          <DocNoticesProvider>
            <DocChangeNotice documentPath={skill} />
          </DocNoticesProvider>
        </SingleFileModeProvider>,
      );
      const shown = await screen.findByRole('region', { name: 'File change notice' });
      expect(shown.textContent).toContain(says);
      cleanup();
    }
  });
});
