import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { BrainAudienceIcon } from '@/cloud-web/BrainAudienceIcon';
import { takeNewDocumentIntent } from '@/lib/new-doc-intent';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { type NewFileBrain, WebNewDocumentDialog } from './WebNewDocumentDialog';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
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
    expect(takeNewDocumentIntent('/acme/roadmap/')).toBe(true);
  });
});
