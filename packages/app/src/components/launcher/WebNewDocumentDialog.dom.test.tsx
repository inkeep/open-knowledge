import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BrainAudienceIcon } from '@/cloud-web/BrainAudienceIcon';
import { newDocumentHref, takeNewDocumentIntent } from '@/lib/new-doc-intent';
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
  render(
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

    await userEvent.click(picker);
    const team = await screen.findByRole('option', { name: /Handbook/ });
    const restricted = screen.getByRole('option', { name: /Roadmap/ });
    const unknown = screen.getByRole('option', { name: /Scratch/ });

    expect(within(team).getByRole('img', { name: 'Team' })).toBeTruthy();
    expect(within(restricted).getByRole('img', { name: 'Private' })).toBeTruthy();
    expect(unknown.textContent).toBe('Scratch');
    expect(within(unknown).queryByRole('img')).toBeNull();

    await userEvent.click(restricted);

    expect(within(picker).getByRole('img', { name: 'Private' })).toBeTruthy();
    expect(within(picker).queryByRole('img', { name: 'Team' })).toBeNull();
  });

  test('Continue hands back the chosen project, ready to name a new file there', async () => {
    const onChoose = vi.fn<(brain: NewFileBrain, href: string) => void>();
    const dialog = renderDialog([HANDBOOK, ROADMAP], onChoose);

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Brain' }));
    await userEvent.click(await screen.findByRole('option', { name: /Roadmap/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));

    expect(onChoose).toHaveBeenCalledExactlyOnceWith(ROADMAP, newDocumentHref('/acme/roadmap/'));
    expect(takeNewDocumentIntent('/acme/roadmap/')).toBe(true);
  });
});
