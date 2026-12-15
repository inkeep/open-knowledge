import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import type { StoredSkillFile } from '@/lib/skills-api';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { SkillFileDraft } from './SkillFileViewer';

const SCRIPT = 'console.log("one");\n';
const writeSkillFile = vi.fn<typeof import('@/lib/skills-api').writeSkillFile>(
  async ({ path }) => ({ ok: true, path }),
);
const loaded = vi.fn(async () => ({
  ok: true as const,
  text: SCRIPT,
  storedFile: undefined as StoredSkillFile | undefined,
}));

vi.mock('@/lib/skills-api', () => ({
  loadSkillFileText: () => loaded(),
  checkSkillFileText: async () => ({ kind: 'unchanged' }),
  writeSkillFile,
}));
vi.mock('@/components/TextViewer', async () => {
  const { useEffect, useState } = await import('react');
  return {
    TextViewer: ({
      loadText,
      onChange,
    }: {
      loadText: (signal: AbortSignal) => Promise<{ text: string }>;
      onChange?: (text: string) => void;
    }) => {
      const [loadOnMount] = useState(() => loadText);
      const [text, setText] = useState<string | null>(null);
      useEffect(() => {
        void loadOnMount(new AbortController().signal).then((result) => setText(result.text));
      }, [loadOnMount]);
      if (text === null) return null;
      return onChange ? (
        <textarea
          aria-label="Script source"
          defaultValue={text}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <pre>{text}</pre>
      );
    },
  };
});

const { SkillFileViewer } = await import('./SkillFileViewer');

afterEach(() => {
  toast.clearAll();
  cleanup();
  writeSkillFile.mockReset();
  loaded.mockClear();
  loaded.mockImplementation(async () => ({ ok: true, text: SCRIPT, storedFile: undefined }));
  setBrowserBrainId(null);
});

function signInAs(role: 'viewer' | 'editor') {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
}

function renderScriptAs(role: 'viewer' | 'editor', name = 'demo-skill') {
  signInAs(role);
  renderWithI18n(<SkillFileViewer scope="project" name={name} path="scripts/capture.mjs" />);
}

function DraftKeptByTheEditorArea({ opening }: { opening: number }) {
  const [draft, setDraft] = useState<SkillFileDraft | null>(null);
  return (
    <SkillFileViewer
      key={opening}
      scope="project"
      name="demo-skill"
      path="scripts/capture.mjs"
      savedDraft={draft}
      onDraftChange={(value) => setDraft(value)}
    />
  );
}

const STALE_SAVE_REFUSED = async () => ({
  ok: false as const,
  error: 'changed',
  conflict: true as const,
});

async function editAndSave(text: string) {
  const source = await screen.findByRole('textbox', { name: 'Script source' });
  fireEvent.change(source, { target: { value: text } });
  const save = screen.getByRole('button', { name: 'Save' });
  await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
  fireEvent.click(save);
  return save;
}

describe('a script in a project skill opened in Skills Studio', () => {
  test('a Brain Editor can edit it and the save carries the text it was opened with', async () => {
    renderScriptAs('editor');

    expect(screen.queryByText(/Read-only file/)).toBeNull();
    const source = await screen.findByRole('textbox', { name: 'Script source' });
    fireEvent.change(source, { target: { value: 'console.log("two");\n' } });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(writeSkillFile).toHaveBeenCalledWith(
        {
          scope: 'project',
          name: 'demo-skill',
          path: 'scripts/capture.mjs',
          host: undefined,
          content: 'console.log("two");\n',
          base: SCRIPT,
          fileAttempt: { idempotencyKey: expect.any(String) },
        },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
  });

  test('returning to the submitted text reuses the save even after an offline retry', async () => {
    writeSkillFile
      .mockResolvedValueOnce({ ok: false, error: 'Lost reply' })
      .mockResolvedValueOnce({ ok: false, error: 'Offline', unsent: true });
    renderScriptAs('editor');
    await editAndSave('two');
    await screen.findByText('Not saved. Your edits stay here until you click Save.');
    const source = screen.getByRole('textbox', { name: 'Script source' });
    fireEvent.change(source, { target: { value: 'three' } });
    const save = await editAndSave('two');
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    const attempts = writeSkillFile.mock.calls.map(([input]) => input.fileAttempt);
    expect(attempts[0]?.idempotencyKey).toEqual(expect.any(String));
    expect(attempts[1]).toBe(attempts[0]);
    expect(attempts[2]).toBe(attempts[0]);
  });

  test('a save that never left the client can be sent after reconnecting', async ({
    onTestFinished,
  }) => {
    writeSkillFile.mockResolvedValueOnce({ ok: false, error: 'Offline', unsent: true });
    renderScriptAs('editor');
    const save = await editAndSave('two');
    await screen.findByText('Not saved. Your edits stay here until you click Save.');
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
    onTestFinished(() => later.mockRestore());
    fireEvent.click(save);
    await waitFor(() => expect(writeSkillFile).toHaveBeenCalledTimes(2));
  });

  test('a fresh edit after discarding a refused save can use the same text and base after expiry', async ({
    onTestFinished,
  }) => {
    writeSkillFile.mockImplementationOnce(STALE_SAVE_REFUSED);
    renderScriptAs('editor');
    await editAndSave('two');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard edits and reload' }));
    await waitFor(() => expect(loaded).toHaveBeenCalledTimes(2));
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
    onTestFinished(() => later.mockRestore());
    await editAndSave('two');
    await waitFor(() => expect(writeSkillFile).toHaveBeenCalledTimes(2));
    const keys = writeSkillFile.mock.calls.map(([input]) => input.fileAttempt?.idempotencyKey);
    expect(keys).toEqual([expect.any(String), expect.any(String)]);
    expect(keys[1]).not.toBe(keys[0]);
  });

  test('a save refused because the file changed can be discarded for the latest text, which the next save is based on', async () => {
    writeSkillFile.mockImplementation(STALE_SAVE_REFUSED);
    renderScriptAs('editor');

    const save = await editAndSave('console.log("two");\n');

    const reload = await screen.findByRole('button', { name: 'Discard edits and reload' });
    expect(screen.getByRole('alert').textContent).toContain('your edits were not saved');
    expect(save.hasAttribute('disabled')).toBe(true);

    const LATEST = 'console.log("latest");\n';
    loaded.mockImplementation(async () => ({ ok: true, text: LATEST, storedFile: undefined }));
    writeSkillFile.mockReset();
    reload.focus();
    fireEvent.click(reload);

    const reloaded = await waitFor(() => {
      const shown = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Script source' });
      expect(shown.value).toBe(LATEST);
      return shown;
    });
    expect(screen.queryByRole('button', { name: 'Discard edits and reload' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.contains(reloaded)).toBe(true);

    await editAndSave('console.log("three");\n');

    await waitFor(() =>
      expect(writeSkillFile).toHaveBeenLastCalledWith(
        expect.objectContaining({ content: 'console.log("three");\n', base: LATEST }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
  });

  test('a refused save stays refused when the file is reopened with its draft', async () => {
    writeSkillFile.mockImplementation(STALE_SAVE_REFUSED);
    signInAs('editor');
    const { rerender } = renderWithI18n(<DraftKeptByTheEditorArea opening={1} />);

    await editAndSave('console.log("two");\n');
    await screen.findByRole('button', { name: 'Discard edits and reload' });

    rerender(<DraftKeptByTheEditorArea opening={2} />);

    expect(await screen.findByRole('button', { name: 'Discard edits and reload' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
  });

  test.each(['editor', 'viewer'] as const)(
    'a stored file says why its contents are not shown to a Brain %s',
    async (role) => {
      loaded.mockImplementation(async () => ({
        ok: true,
        text: '',
        storedFile: { assetPath: '.agents/skills/demo-skill/scripts/capture.mjs' },
      }));
      renderScriptAs(role);

      expect(await screen.findByText(/kept as a stored file/)).toBeTruthy();
      expect(screen.getByText('demo-skill', { selector: 'bdi' }).parentElement?.textContent).toBe(
        'Read-only file in the demo-skill skill',
      );
      expect(screen.queryByRole('textbox', { name: 'Script source' })).toBeNull();
      expect(document.querySelector('pre')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
      expect(loaded).toHaveBeenCalledTimes(1);
    },
  );

  test('a script that turns read-only while open is not read again', async () => {
    renderScriptAs('editor');
    await screen.findByRole('textbox', { name: 'Script source' });

    act(() => {
      bindBrowserBrainPrincipal(brainPrincipalFor('viewer', 'principal-editor'));
    });

    expect(
      (await screen.findByText('demo-skill', { selector: 'bdi' })).parentElement?.textContent,
    ).toBe('Read-only file in the demo-skill skill');
    expect(await screen.findByText(SCRIPT.trim())).toBeTruthy();
    expect(loaded).toHaveBeenCalledTimes(1);
  });

  test('a Brain Viewer sees it read-only', () => {
    renderScriptAs('viewer');

    const name = screen.getByText('demo-skill', { selector: 'bdi' });
    const line = name.parentElement;
    if (line === null) throw new Error('Expected the skill name to be in the read-only banner');
    expect(line.textContent).toBe('Read-only file in the demo-skill skill');
    expect(getComputedStyle(name).color).toBe(getComputedStyle(line).color);
    expect(getComputedStyle(line).fontWeight).toBe('400');
    expect(getComputedStyle(name).fontWeight).toBe('500');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  test("Open Knowledge's own skills stay read-only for a Brain Editor", () => {
    renderScriptAs('editor', 'openknowledge');

    expect(screen.getByText('openknowledge', { selector: 'bdi' }).parentElement?.textContent).toBe(
      'Read-only file in the openknowledge skill',
    );
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});
