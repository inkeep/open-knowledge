import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BrainAudienceIcon } from '@/cloud-web/BrainAudienceIcon';
import { takeNewDocumentIntent } from '@/lib/new-doc-intent';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { type NewFileBrain, WebNewDocumentDialog } from './WebNewDocumentDialog';

afterEach(() => {
  cleanup();
  takeNewDocumentIntent('');
});

const HANDBOOK: NewFileBrain = {
  brainId: 'p1',
  name: 'Handbook',
  workspaceName: 'Acme',
  path: '/acme/handbook/',
  icon: <BrainAudienceIcon audience="team" />,
};
const ROADMAP: NewFileBrain = {
  brainId: 'p2',
  name: 'Roadmap',
  workspaceName: 'Acme',
  path: '/acme/roadmap/',
  icon: <BrainAudienceIcon audience="restricted" />,
};

function renderDialog(
  brains: readonly NewFileBrain[],
  onChoose: (brain: NewFileBrain, href: string) => void = () => {},
) {
  renderWithI18n(
    <WebNewDocumentDialog
      open
      onOpenChange={() => {}}
      brains={brains}
      showWorkspaceNames={false}
      onChoose={onChoose}
      returnFocusRef={{ current: null }}
    />,
  );
  return screen.getByRole('dialog', { name: 'New file' });
}

function descriptionOf(element: HTMLElement): string | null {
  const id = element.getAttribute('aria-describedby');
  return id === null ? null : (document.getElementById(id)?.textContent ?? null);
}

describe('the New file dialog', () => {
  test('asks which project the new file goes in and continues from there', () => {
    const dialog = renderDialog([HANDBOOK, ROADMAP]);

    expect(descriptionOf(dialog)).toBe('Choose a brain for the new file.');
    expect(within(dialog).getByRole('combobox', { name: 'Brain' }).textContent).toBe('Handbook');
    expect(within(dialog).getByRole('button', { name: 'Continue' })).toBeTruthy();
  });

  test("shows each project's own icon, in the list and on the chosen project", async () => {
    const dialog = renderDialog([
      HANDBOOK,
      ROADMAP,
      { ...HANDBOOK, brainId: 'p3', name: 'Scratch', icon: undefined },
    ]);
    const picker = within(dialog).getByRole('combobox', { name: 'Brain' });

    expect(within(picker).getByRole('img', { name: 'Team' })).toBeTruthy();

    await page
      .getByRole('dialog', { name: 'New file' })
      .getByRole('combobox', { name: 'Brain' })
      .click();
    const team = await screen.findByRole('option', { name: /Handbook/ });
    const restricted = screen.getByRole('option', { name: /Roadmap/ });
    const unknown = screen.getByRole('option', { name: /Scratch/ });

    expect(within(team).getByRole('img', { name: 'Team' })).toBeTruthy();
    expect(within(restricted).getByRole('img', { name: 'Private' })).toBeTruthy();
    expect(unknown.textContent).toBe('Scratch');
    expect(within(unknown).queryByRole('img')).toBeNull();

    await page.getByRole('option', { name: /Roadmap/ }).click();

    await within(picker).findByRole('img', { name: 'Private' });
    expect(within(picker).queryByRole('img', { name: 'Team' })).toBeNull();
  });

  test('Continue hands back the chosen project, ready to name a new file there', async () => {
    const onChoose = vi.fn<(brain: NewFileBrain, href: string) => void>();
    renderDialog([HANDBOOK, ROADMAP], onChoose);
    const dialog = page.getByRole('dialog', { name: 'New file' });
    const picker = dialog.getByRole('combobox', { name: 'Brain' });

    await picker.click();
    await page.getByRole('option', { name: /Roadmap/ }).click();
    await expect.element(picker).toMatchTextContent(/Roadmap/);
    await dialog.getByRole('button', { name: 'Continue' }).click();

    expect(onChoose).toHaveBeenCalledExactlyOnceWith(ROADMAP, '/acme/roadmap/#new-doc');
    expect(takeNewDocumentIntent('/acme/roadmap/')).toEqual({ fileName: 'untitled.md' });
  });

  test('opens with the file name "untitled", selected so typing replaces it', () => {
    const dialog = renderDialog([HANDBOOK]);
    const name = within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'File name' });

    expect(name.value).toBe('untitled');
    expect(document.activeElement).toBe(name);
    expect([name.selectionStart, name.selectionEnd]).toEqual([0, 'untitled'.length]);
  });

  test('the typed name goes with the brain to the new file', async () => {
    const onChoose = vi.fn<(brain: NewFileBrain, href: string) => void>();
    renderDialog([HANDBOOK], onChoose);
    const dialog = page.getByRole('dialog', { name: 'New file' });

    await dialog.getByRole('textbox', { name: 'File name' }).fill('Meeting notes');
    await dialog.getByRole('button', { name: 'Continue' }).click();

    expect(onChoose).toHaveBeenCalledExactlyOnceWith(HANDBOOK, '/acme/handbook/#new-doc');
    expect(takeNewDocumentIntent('/acme/handbook/')).toEqual({ fileName: 'Meeting notes.md' });
  });

  test('Enter in the name field continues', () => {
    const onChoose = vi.fn<(brain: NewFileBrain, href: string) => void>();
    const dialog = renderDialog([HANDBOOK], onChoose);

    fireEvent.keyDown(within(dialog).getByRole('textbox', { name: 'File name' }), {
      key: 'Enter',
      keyCode: 13,
    });

    expect(onChoose).toHaveBeenCalledExactlyOnceWith(HANDBOOK, '/acme/handbook/#new-doc');
  });

  test.each([
    ['while a composition is active', { isComposing: true, keyCode: 13 }],
    ["that confirms Safari's composition", { isComposing: false, keyCode: 229 }],
  ])('an Enter %s stays with the input method and the name field', (_label, composing) => {
    const onChoose = vi.fn<(brain: NewFileBrain, href: string) => void>();
    const dialog = renderDialog([HANDBOOK], onChoose);

    const notCanceled = fireEvent.keyDown(
      within(dialog).getByRole('textbox', { name: 'File name' }),
      { key: 'Enter', ...composing },
    );

    expect(notCanceled).toBe(true);
    expect(onChoose).not.toHaveBeenCalled();
    expect(takeNewDocumentIntent('/acme/handbook/')).toBeNull();
  });

  test.each([
    ['a slash', 'plans/q3', 'Remove the slash from the name.'],
    ['nothing', '   ', 'Name cannot be empty'],
    ['over 255 bytes once .md is added', 'a'.repeat(253), 'to 255 bytes or fewer.'],
  ])(
    'a name with %s shows why under the field and keeps the dialog open',
    async (_label, typed, why) => {
      const onChoose = vi.fn<(brain: NewFileBrain, href: string) => void>();
      renderDialog([HANDBOOK], onChoose);
      const dialog = page.getByRole('dialog', { name: 'New file' });
      const name = dialog.getByRole('textbox', { name: 'File name' });

      await name.fill(typed);
      await dialog.getByRole('button', { name: 'Continue' }).click();

      const alert = await screen.findByRole('alert');
      const field = screen.getByRole('textbox', { name: 'File name' });
      expect(alert.textContent).toMatch(why);
      expect(descriptionOf(field)).toMatch(why);
      expect(field.getAttribute('aria-invalid')).toBe('true');
      await expect.element(dialog).toBeVisible();
      expect(onChoose).not.toHaveBeenCalled();
      expect(takeNewDocumentIntent('/acme/handbook/')).toBeNull();
    },
  );
});
