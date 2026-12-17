import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShareReceiveMissPanel } from './ShareReceiveMissPanel';

test.each([
  ['doc', 'Document notes/plan could not be found.'],
  ['folder', 'Folder notes/plan could not be found.'],
] as const)('a missing %s offers local navigation', async (kind, description) => {
  const { href } = window.location;
  const state: unknown = window.history.state;
  onTestFinished(() => window.history.replaceState(state, '', href));
  window.history.replaceState(state, '', '#/other/');

  renderWithI18n(<ShareReceiveMissPanel nav={{ kind, path: 'notes/plan' }} />);
  const browse = page.getByRole('button', { name: 'Browse folder', description });
  await expect.element(browse).toHaveFocus();
  await browse.click();
  expect(window.location.hash).toBe('#/notes/');
});
