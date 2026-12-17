import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { NewSkillDialog } from './NewSkillDialog';

function renderDialog(existingNames: Set<string> = new Set()) {
  const onCreate = vi.fn();
  renderWithI18n(
    <NewSkillDialog
      open
      scope="project"
      existingNames={existingNames}
      busy={false}
      onOpenChange={() => {}}
      onCreate={onCreate}
    />,
  );
  return onCreate;
}

describe('NewSkillDialog (PRD-7602)', () => {
  const name = page.getByLabelText('Name', { exact: true });
  const create = page.getByRole('button', { name: 'Create', exact: true });

  test('a typed name and description flow through', async () => {
    const onCreate = renderDialog();

    await name.fill('my-skill');
    await page.getByLabelText('Description', { exact: true }).fill('Does a thing.');
    await create.click();

    expect(onCreate).toHaveBeenCalledExactlyOnceWith({
      name: 'my-skill',
      description: 'Does a thing.',
    });
  });

  test('rejects an invalid name and a duplicate, without calling onCreate', async () => {
    const onCreate = renderDialog(new Set(['taken']));
    const alert = page.getByRole('alert');

    await name.fill('Bad Name');
    await create.click();
    await expect.element(alert).toMatchTextContent(/lowercase/i);
    expect(onCreate).not.toHaveBeenCalled();

    await name.fill('taken');
    await create.click();
    await expect.element(alert).toMatchTextContent(/already exists/i);
    expect(onCreate).not.toHaveBeenCalled();
  });
});
