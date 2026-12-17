import { screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { PlanChecklist } from './PlanChecklist';

const p = (content: string, status?: string) => ({ content, status });

describe('PlanChecklist', () => {
  test('starts collapsed — the toggle reads `Plan (0/3)`, no list visible', () => {
    renderWithI18n(<PlanChecklist plan={[p('one'), p('two'), p('three')]} />);
    expect(screen.getByRole('button', { name: 'Plan (0/3)' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.queryByRole('list')).toBeNull();
  });

  test('clicking the toggle expands then collapses — aria-expanded and list mount both track', async () => {
    renderWithI18n(<PlanChecklist plan={[p('one'), p('two', 'completed'), p('three')]} />);
    const toggle = page.getByRole('button', { name: /^Plan \(/ });

    await toggle.click();
    expect(toggle.element()).toHaveAttribute('aria-expanded', 'true');
    expect(page.getByRole('list').getByRole('listitem').elements()).toHaveLength(3);

    await toggle.click();
    expect(toggle.element()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list')).toBeNull();
  });

  test('expanded state survives a plan-prop update — stream ticks do not close the drawer', async () => {
    const initial = [p('one'), p('two'), p('three')];
    const { rerender } = renderWithI18n(<PlanChecklist plan={initial} />);
    const toggle = page.getByRole('button', { name: /^Plan \(/ });
    await toggle.click();
    expect(toggle.element()).toHaveAttribute('aria-expanded', 'true');

    const next = [p('one', 'completed'), p('two'), p('three')];
    rerender(<PlanChecklist plan={next} />);
    expect(toggle.element()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('list')).toBeVisible();
    expect(toggle.element()).toHaveAccessibleName('Plan (1/3)');
  });

  describe('approval row (PRD-8022)', () => {
    const handlers = {
      onApprove: () => {},
      onAskChanges: () => {},
      onReject: () => {},
    };

    test('hidden without approval, hidden when every item is completed', () => {
      const { rerender } = renderWithI18n(<PlanChecklist plan={[p('one')]} />);
      expect(screen.getByRole('button', { name: 'Plan (0/1)' })).toBeVisible();
      expect(screen.queryByTestId('agent-thread-plan-approval')).toBeNull();

      rerender(<PlanChecklist plan={[p('one', 'completed')]} approval={handlers} />);
      expect(screen.getByRole('button', { name: 'Plan (1/1)' })).toBeVisible();
      expect(screen.queryByTestId('agent-thread-plan-approval')).toBeNull();
    });

    test('shown when approval provided and at least one item is pending, with all three buttons', () => {
      renderWithI18n(
        <PlanChecklist
          plan={[p('one'), p('two', 'in_progress'), p('three', 'completed')]}
          approval={handlers}
        />,
      );
      expect(screen.getByTestId('agent-thread-plan-approval')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Approve & proceed' })).toBeVisible();
      expect(screen.getByRole('button', { name: 'Ask changes…' })).toBeVisible();
      expect(screen.getByRole('button', { name: 'Reject' })).toBeVisible();
    });

    test('Ask changes label carries a trailing ellipsis to signal further input', () => {
      renderWithI18n(<PlanChecklist plan={[p('one')]} approval={handlers} />);
      expect(screen.getByTestId('agent-thread-plan-approval-ask-changes')).toHaveTextContent(
        'Ask changes…',
      );
    });

    test('each button fires its own handler exactly once', async () => {
      let approve = 0;
      let ask = 0;
      let reject = 0;
      renderWithI18n(
        <PlanChecklist
          plan={[p('one')]}
          approval={{
            onApprove: () => {
              approve += 1;
            },
            onAskChanges: () => {
              ask += 1;
            },
            onReject: () => {
              reject += 1;
            },
          }}
        />,
      );
      await page.getByRole('button', { name: 'Approve & proceed' }).click();
      await page.getByRole('button', { name: 'Ask changes…' }).click();
      await page.getByRole('button', { name: 'Reject' }).click();
      expect(approve).toBe(1);
      expect(ask).toBe(1);
      expect(reject).toBe(1);
    });

    test('the approval row auto-expands the checklist so the user sees what they are approving', () => {
      renderWithI18n(<PlanChecklist plan={[p('one')]} approval={handlers} />);
      expect(screen.getByRole('button', { name: 'Plan (0/1)' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      expect(screen.getByRole('list')).toBeVisible();
      expect(screen.getByTestId('agent-thread-plan-approval')).toBeVisible();
    });
  });

  test('completed entries render with a checked glyph and line-through', async () => {
    renderWithI18n(<PlanChecklist plan={[p('one'), p('two', 'completed'), p('three')]} />);
    await page.getByRole('button', { name: 'Plan (1/3)' }).click();
    const items = screen.getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual(['☐one', '☑two', '☐three']);
    expect(items.map((item) => getComputedStyle(item).textDecorationLine)).toEqual([
      'none',
      'line-through',
      'none',
    ]);
  });
});
