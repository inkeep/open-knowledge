import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { expectToastExpiresIn, shownNotices } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type BulkSkillMoveResult, showBulkSkillMoveToasts } from './skill-bulk-move-toasts';

function moved(name: string, warnings?: string[]): BulkSkillMoveResult {
  return {
    key: `project/${name}`,
    name,
    result: {
      ok: true,
      scope: 'global',
      droppedLocations: [],
      ...(warnings === undefined ? {} : { warnings }),
    },
  };
}

beforeEach(async () => {
  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  renderWithI18n(<BaseToaster />);
});

afterEach(() => {
  cleanup();
  toast.clearAll();
});

const tray = page.getByRole('region', { name: 'Notifications', exact: true });
const warning = tray.getByRole('dialog', { name: 'Some skills were moved with a warning' });

describe('the toasts after a bulk skill move', () => {
  test('skills that moved with warnings are listed in one warning for 30 seconds', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    showBulkSkillMoveToasts({
      results: [
        moved('alpha', ['cursor already holds a different "alpha" skill; it was left alone.']),
        moved('beta'),
        moved('gamma', [
          'The skill moved to global, but installing it for claude failed (disk full).',
          'Its recorded version could not be refreshed.',
        ]),
      ],
      toScope: 'global',
    });

    await expect.element(warning).toBeVisible();
    expect(tray.getByRole('dialog').elements()).toHaveLength(1);
    const list = warning.getByRole('list');
    expect(list.element()).toBeInstanceOf(HTMLUListElement);
    expect(list.element().closest('p')).toBeNull();
    expect(
      list
        .getByRole('listitem')
        .elements()
        .map((item) => item.textContent),
    ).toEqual([
      'alpha: cursor already holds a different "alpha" skill; it was left alone.',
      'gamma: The skill moved to global, but installing it for claude failed (disk full). Its recorded version could not be refreshed.',
    ]);
    const skill = list.getByText('alpha', { exact: true }).element();
    const row = list.getByRole('listitem').first().element();
    expect(skill.localName).toBe('bdi');
    expect(getComputedStyle(skill).fontWeight).toBe('500');
    expect(getComputedStyle(row).fontWeight).toBe('400');
    expect(getComputedStyle(skill).color).toBe(
      getComputedStyle(warning.getByRole('heading').element()).color,
    );
    expect(getComputedStyle(skill).color).not.toBe(getComputedStyle(row).color);
    await expectToastExpiresIn(warning, 30_000);
  });

  test('a bulk move with no warnings and nothing retained is a plain success', async () => {
    showBulkSkillMoveToasts({
      results: [moved('alpha'), moved('beta')],
      toScope: 'project',
    });

    await expect
      .element(tray.getByRole('dialog', { name: 'Moved 2 skills to Brain' }))
      .toBeVisible();
    expect(shownNotices()).toEqual([
      { type: 'success', title: 'Moved 2 skills to Brain', description: null },
    ]);
  });

  test('closing the list of warned skills keeps the retained-copy summary visible', async ({
    onTestFinished,
  }) => {
    showBulkSkillMoveToasts({
      results: [
        moved('alpha', ['cursor already holds a different "alpha" skill; it was left alone.']),
        {
          key: 'project/beta',
          name: 'beta',
          result: {
            ok: false,
            error: 'Source removal failed.',
            outcome: { kind: 'coherent', moveState: 'destination_retained', sourceState: 'intact' },
            droppedLocations: [],
          },
        },
      ],
      toScope: 'project',
    });

    const summary = tray.getByRole('dialog', { name: 'Moved 1 of 2 skills to Brain' });
    await expect.element(warning).toBeVisible();
    await expect.element(summary).toBeVisible();
    expect(tray.getByRole('dialog').elements()).toHaveLength(2);
    await warning.getByRole('button', { name: 'Close toast' }).click();
    await expect.element(warning).not.toBeInTheDocument();
    await expect.element(summary).toBeVisible();
    const held = summary.element();
    onTestFinished(() => dynamicActivate('en'));
    await dynamicActivate('es');
    const translated = page.getByRole('dialog', { name: '1 de 2 habilidades movidas a Cerebro' });
    await expect.element(translated).toBeVisible();
    expect(translated.element()).toBe(held);
    await expect
      .element(translated)
      .toHaveAccessibleDescription(/copia redundante en Cerebro de: beta/);
  });
});
