import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { resolveStyleValue } from './corner-card-rendering.test-helper';
import { openCornerWindow } from './corner-stack-window.test-helper';
import { paneButton, paneUnit } from './pane-window.test-helper';

test('a corner card takes the clicks it covers, and the terminal gets them once it is dismissed', async () => {
  await openCornerWindow({ terminal: true, feedback: true });
  await paneButton('Terminal').click();
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(input).toBeVisible();

  const terminal = paneUnit('terminal');
  const bounds = terminal.getBoundingClientRect();
  const spacing = Number.parseFloat(resolveStyleValue('width', 'var(--spacing)'));
  const point = {
    x: Math.ceil(bounds.left + spacing * 4),
    y: Math.floor(bounds.bottom - spacing * 4),
  };
  const stack = page.getByTestId('corner-card-stack');

  let target: Node | null = null;
  const record = (event: MouseEvent) => {
    if (event.isTrusted && event.target instanceof Node) target = event.target;
  };
  document.addEventListener('click', record, true);
  onTestFinished(() => document.removeEventListener('click', record, true));
  const clickHits = async (element: Element, at: string) => {
    target = null;
    await userEvent.pointer({ keys: '[MouseLeft]', coords: point });
    expect(element.contains(target), at).toBe(true);
  };
  const expectEmptyCorner = async () => {
    await expect.element(stack).not.toBeVisible();
    expect(stack.element().getClientRects()).toHaveLength(0);
  };

  const notice = page
    .getByRole('region', { name: 'Updates and feedback', exact: true })
    .getByRole('region', { name: 'Share feedback', exact: true });
  await expect.element(notice).toBeVisible();
  await clickHits(notice.element(), 'the card covering that same point');
  await notice.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(notice).not.toBeInTheDocument();

  await expectEmptyCorner();
  await clickHits(terminal, 'the terminal beneath the emptied corner');
});
