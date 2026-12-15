import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_NEW_SKILL_DESCRIPTION } from '@/hooks/use-create-blank-skill';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { NewSkillDialog } from './NewSkillDialog';

afterEach(() => cleanup());

test.each([
  { scope: 'project', folder: '.agents/skills' },
  { scope: 'global', folder: '~/.agents/skills' },
] as const)('a new $scope skill says it is saved in $folder', ({ scope, folder }) => {
  render(
    <NewSkillDialog
      open
      onOpenChange={() => {}}
      scope={scope}
      existingNames={new Set()}
      busy={false}
      onCreate={() => {}}
    />,
  );

  expect(screen.getByRole('dialog', { name: 'New skill' })).toHaveAccessibleDescription(
    expect.stringContaining(`It is saved in ${folder}.`),
  );
});

test('the description opens empty and a blank create saves the default description', async () => {
  const onCreate = vi.fn();
  render(
    <NewSkillDialog
      open
      onOpenChange={() => {}}
      scope="project"
      existingNames={new Set()}
      busy={false}
      onCreate={onCreate}
    />,
  );

  const description = screen.getByRole('textbox', { name: 'Description' });
  expect(description).toHaveValue('');
  expect(description).toHaveAttribute('placeholder', DEFAULT_NEW_SKILL_DESCRIPTION);

  await userEvent.click(screen.getByRole('button', { name: 'Create' }));

  expect(onCreate).toHaveBeenCalledWith({
    name: 'new-skill',
    description: DEFAULT_NEW_SKILL_DESCRIPTION,
  });
});

test('pre-fills the first free name when new-skill is taken', async () => {
  const onCreate = vi.fn();
  render(
    <NewSkillDialog
      open
      onOpenChange={() => {}}
      scope="project"
      existingNames={new Set(['new-skill'])}
      busy={false}
      onCreate={onCreate}
    />,
  );

  expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('new-skill-2');

  await userEvent.click(screen.getByRole('button', { name: 'Create' }));

  expect(onCreate).toHaveBeenCalledWith({
    name: 'new-skill-2',
    description: DEFAULT_NEW_SKILL_DESCRIPTION,
  });
});

test('what was typed survives a change to the existing skill names while the dialog is open', async () => {
  const props = {
    open: true,
    onOpenChange: () => {},
    scope: 'global',
    busy: false,
    onCreate: () => {},
  } as const;
  const { rerender } = render(<NewSkillDialog {...props} existingNames={new Set()} />);

  const name = screen.getByRole('textbox', { name: 'Name' });
  const description = screen.getByRole('textbox', { name: 'Description' });
  await userEvent.clear(name);
  await userEvent.type(name, 'drafted');
  await userEvent.type(description, 'Typed by hand.');

  rerender(<NewSkillDialog {...props} existingNames={new Set(['drafted', 'new-skill'])} />);

  expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('drafted');
  expect(screen.getByRole('textbox', { name: 'Description' })).toHaveValue('Typed by hand.');
});

test('the dialog cannot be dismissed while a create is in flight', async () => {
  const onOpenChange = vi.fn();
  const props = {
    open: true,
    onOpenChange,
    scope: 'project',
    existingNames: new Set<string>(),
    onCreate: () => {},
  } as const;
  const { rerender } = render(<NewSkillDialog {...props} busy />);

  await userEvent.keyboard('{Escape}');
  await userEvent.click(screen.getByRole('button', { name: 'Close' }));

  expect(onOpenChange).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog', { name: 'New skill' })).toBeInTheDocument();

  rerender(<NewSkillDialog {...props} busy={false} />);
  await userEvent.keyboard('{Escape}');

  expect(onOpenChange).toHaveBeenCalledWith(false);
});
