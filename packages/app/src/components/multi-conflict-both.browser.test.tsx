import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ConflictView } from './ConflictView';

const side = (pilot: string, owner: string) =>
  `# Launch checklist\n\n## Now\n\n${pilot}\n\n- Owner: ${owner}\n- Status: in review\n`;

const OURS = side('We open the pilot once docs and a rollback plan are ready.', 'Marcus Webb');
const BASE = side('We open the pilot once docs are ready.', 'Sam Ford');
const THEIRS = side(
  'We open the pilot once docs, the guide, and coverage are ready.',
  'Priya Raman',
);

function renderView(onResolve = vi.fn<(contents: string) => void>()) {
  renderWithI18n(
    <div style={{ height: 480 }}>
      <ConflictView
        fileName="notes/launch-checklist.md"
        ours={OURS}
        base={BASE}
        theirs={THEIRS}
        onResolve={onResolve}
      />
    </div>,
  );
  return onResolve;
}

const current = page.getByRole('button', { name: /^Accept current/ });
const both = page.getByRole('button', { name: /^Accept both/ });
const apply = page.getByRole('button', { name: 'Apply changes' });

describe('multi-conflict resolution', () => {
  test('accepting both on every conflict writes no markers and loses no content', async () => {
    const onResolve = renderView();
    await expect.element(both).toHaveLength(2);
    await both.first().click();
    await expect.element(both).toHaveLength(1);
    await both.click();

    await apply.click();

    expect(onResolve).toHaveBeenCalledOnce();
    const resolved = onResolve.mock.lastCall?.[0];
    expect(resolved).not.toMatch(/^(<{7} |={7}$|>{7} |\|{7} )/m);
    expect(resolved).toContain('Marcus Webb');
    expect(resolved).toContain('Priya Raman');
    expect(resolved).toContain('a rollback plan are ready.');
    expect(resolved).toContain('coverage are ready.');
  });

  test('undo and redo unwind every conflict, including from fully resolved', async () => {
    renderView();
    await expect.element(current).toHaveLength(2);
    await current.first().click();
    await expect.element(current).toHaveLength(1);
    await current.click();
    await expect.element(apply).toBeEnabled();
    expect(current.elements()).toHaveLength(0);

    const undo = page.getByRole('button', { name: 'Undo' });
    await undo.click();
    await expect.element(current).toHaveLength(1);
    await undo.click();
    await expect.element(current).toHaveLength(2);

    const redo = page.getByRole('button', { name: 'Redo' });
    await redo.click();
    await expect.element(current).toHaveLength(1);
    await redo.click();
    await expect.element(apply).toBeEnabled();
    expect(current.elements()).toHaveLength(0);
  });
});
