import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillLevelSelect } from './SkillLevelSelect';

afterEach(cleanup);

test('the level picker names the current level and asks to move only to a different one', async () => {
  serveDeviceSkills();
  const onRequestMove = vi.fn();
  renderWithI18n(<SkillLevelSelect value="project" onRequestMove={onRequestMove} />);
  const level = screen.getByRole('combobox', { name: 'Level' });
  expect(level).toHaveTextContent('Brain');

  await userEvent.click(level);
  await userEvent.click(await screen.findByRole('option', { name: 'Brain' }));
  await expect.element(level).toHaveFocus();
  expect(onRequestMove).not.toHaveBeenCalled();

  await userEvent.click(level);
  await userEvent.click(await screen.findByRole('option', { name: 'Global' }));
  expect(onRequestMove).toHaveBeenCalledExactlyOnceWith('global');
});
