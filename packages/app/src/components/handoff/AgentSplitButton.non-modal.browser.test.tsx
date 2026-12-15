import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AgentSplitButton } from './AgentSplitButton';

function renderSplitButton() {
  renderWithI18n(
    <div className="flex items-start gap-4 p-4">
      <span data-testid="outside" className="inline-block size-10">
        Page
      </span>
      <AgentSplitButton
        primary="Ask Claude"
        onPrimary={() => {}}
        enabledTargets={[]}
        selectedTargetId={null}
        onSelectTarget={() => {}}
        threadAgents={[
          {
            key: 'registry:claude-acp',
            id: 'claude-acp',
            name: 'Claude',
            selected: true,
            onSelect: () => {},
          },
        ]}
        onOpenSettings={() => {}}
        triggerAriaLabel="Choose agent"
        testIds={{
          primary: 'primary',
          trigger: 'trigger',
          menu: 'menu',
          option: (id) => `option-${id}`,
          terminal: 'terminal',
        }}
      />
    </div>,
  );
}

function hitTarget(element: Element): Element | null {
  const box = element.getBoundingClientRect();
  return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
}

describe('AgentSplitButton non-modal contract', () => {
  afterEach(() => {
    cleanup();
  });

  test('opening the composer picker leaves the rest of the app interactive', async () => {
    renderSplitButton();

    await userEvent.click(screen.getByTestId('trigger'));
    expect(await screen.findByTestId('menu')).toBeDefined();
    expect(document.body.style.pointerEvents).not.toBe('none');
    expect(hitTarget(screen.getByTestId('outside'))).toBe(screen.getByTestId('outside'));
  });

  test('names the In app group "In app" and carries no maturity badge', async () => {
    renderSplitButton();

    await userEvent.click(screen.getByTestId('trigger'));

    const inApp = await screen.findByRole('group', { name: 'In app' });
    expect(inApp.textContent).toContain('In app');
    expect(inApp.textContent).not.toContain('Beta');
  });
});
