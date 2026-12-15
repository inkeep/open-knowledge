import type { ReactNode } from 'react';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ConflictView } from './ConflictView';

const BASE = 'intro\n\nBASE\n';
const OURS = 'intro\n\nOURS\n';

function conflict(theirs: string, onResolve: (content: string) => Promise<void>): ReactNode {
  return (
    <div style={{ height: 600 }}>
      <ConflictView
        fileName="notes/plan.md"
        fromCloud
        base={BASE}
        ours={OURS}
        theirs={theirs}
        footerActions={<span>Use a whole-file version instead</span>}
        onResolve={onResolve}
      />
    </div>
  );
}

describe('ConflictView while Apply is saving', () => {
  test('the chosen resolutions stay as they are until the save settles, then can be changed again', async () => {
    const saved: string[] = [];
    const { promise: saving, resolve: finishSaving } = Promise.withResolvers<void>();
    renderWithI18n(
      conflict('intro\n\nTHEIRS\n', (content) => {
        saved.push(content);
        return saving;
      }),
    );
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    const apply = page.getByRole('button', { name: 'Apply changes', exact: true });

    await page
      .getByRole('button', { name: "Use this computer's change for conflict 1", exact: true })
      .click();
    await expect.element(undo).toBeEnabled();
    await apply.click();

    await expect.element(apply).toHaveAttribute('aria-busy', 'true');
    await expect.element(apply).toBeDisabled();
    await expect.element(undo).toBeDisabled();
    expect(saved).toEqual([OURS]);

    finishSaving();

    await expect.element(apply).not.toHaveAttribute('aria-busy');
    await expect.element(undo).toBeEnabled();
    await undo.click();
    await expect
      .element(page.getByText('Use a whole-file version instead', { exact: true }))
      .toBeVisible();
    expect(saved).toEqual([OURS]);
  });

  test('a conflict whose sides change while a save runs keeps Apply busy until that save settles', async () => {
    const saved: string[] = [];
    const { promise: saving, resolve: finishSaving } = Promise.withResolvers<void>();
    const onResolve = (content: string) => {
      saved.push(content);
      return saved.length === 1 ? saving : Promise.resolve();
    };
    const { rerender } = renderWithI18n(conflict('intro\n\nTHEIRS\n', onResolve));
    const apply = page.getByRole('button', { name: 'Apply changes', exact: true });
    await page
      .getByRole('button', { name: "Use this computer's change for conflict 1", exact: true })
      .click();
    await apply.click();
    await expect.element(apply).toHaveAttribute('aria-busy', 'true');

    rerender(conflict('intro\n\nTHEIRS AGAIN\n', onResolve));
    await page
      .getByRole('button', { name: "Use this computer's change for conflict 1", exact: true })
      .click();

    await expect.element(apply).toHaveAttribute('aria-busy', 'true');
    await expect.element(apply).toBeDisabled();
    finishSaving();
    await expect.element(apply).toBeEnabled();
    await apply.click();
    expect(saved).toEqual([OURS, OURS]);
  });
});
