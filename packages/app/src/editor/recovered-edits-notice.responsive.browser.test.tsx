import { cleanup, screen, within } from '@testing-library/react';
import { assert, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { readRecoveredEdits, removeRecoveredEdit, saveRecoveredEdit } from './recovered-edits';
import { showRecoveredEdit, showRecoveryFailure } from './recovered-edits-notice';
import { clearRecoveryFailure } from './recovery-failure';
import { cloudBrainScope } from './stored-names.test-helper';

const DISCARD = 'Discard recovery copy';
const LONG_PATH =
  'Supporting photographs and observations/Follow-up visits and survey notes/Archive of the original field survey/Field notes/Seasonal survey/Northern district/Printed records/Review/';

function confirmDiscard() {
  return page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Discard copy', exact: true })
    .click();
}

function pointerPosition(button: Element): { x: number; y: number } | undefined {
  const bounds = button.getBoundingClientRect();
  const left = Math.max(0, bounds.left);
  const right = Math.min(document.documentElement.clientWidth, bounds.right);
  const top = Math.max(0, bounds.top);
  const bottom = Math.min(document.documentElement.clientHeight, bounds.bottom);
  if (left >= right || top >= bottom) return undefined;

  const relativeToPadding = (x: number, y: number) => ({
    x: x - bounds.left - button.clientLeft,
    y: y - bounds.top - button.clientTop,
  });
  const centerX = (left + right) / 2;
  const centerY = (top + bottom) / 2;
  if (button.contains(document.elementFromPoint(centerX, centerY))) {
    return relativeToPadding(centerX, centerY);
  }

  for (let y = Math.min(top + 0.5, centerY); y < bottom; y += 1) {
    for (let x = Math.min(left + 0.5, centerX); x < right; x += 1) {
      if (button.contains(document.elementFromPoint(x, y))) {
        return relativeToPadding(x, y);
      }
    }
  }
  return undefined;
}

async function waitForWarningLayout(notifications: HTMLElement): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await expect
    .poll(() =>
      notifications
        .getAnimations({ subtree: true })
        .some((animation) => animation.pending || animation.playState === 'running'),
    )
    .toBe(false);
}

test('can discard the last recovery copy after the warning reflows', async () => {
  const originalViewport = { width: innerWidth, height: innerHeight };
  onTestFinished(async () => {
    toast.clearAll();
    cleanup();
    await page.viewport(originalViewport.width, originalViewport.height);
  });
  await page.viewport(580, 800);
  renderWithI18n(
    <>
      <h1>Workspace home</h1>
      <BaseToaster />
    </>,
  );
  await document.fonts.ready;

  const scope = {
    namespace: '/projects/recovery-notice-reflow',
    storageScope: cloudBrainScope(
      'test-account',
      crypto.randomUUID(),
      'https://recovery.example.test',
    ),
  };
  const save = (name: string) =>
    saveRecoveredEdit(scope, {
      documentPath: LONG_PATH + name,
      branch: 'main',
      markdown: `# Unsaved field notes\n\n${name}`,
      reason: 'document-changed',
      editorKind: 'markdown',
    });
  const last = await save('Station 2');
  const middle = await save('Station 1');
  const first = await save('Station 3');
  for (const copy of [last, middle, first]) showRecoveredEdit(scope, copy);

  const notifications = await screen.findByRole('region', { name: /^Notifications$/ });
  const findWarning = (documentPath: string) =>
    page.elementLocator(notifications).getByRole('dialog', { name: new RegExp(documentPath) });
  const storedIds = async () => (await readRecoveredEdits(scope)).map(({ id }) => id).sort();
  await expect.element(findWarning(last.documentPath)).toBeInTheDocument();
  expect(await storedIds()).toEqual([first.id, middle.id, last.id].sort());

  for (const [copy, expected] of [
    [first, [middle.id, last.id]],
    [middle, [last.id]],
  ] as const) {
    const warning = findWarning(copy.documentPath);
    await warning.getByRole('button', { name: DISCARD }).click();
    await confirmDiscard();
    await expect.element(warning).not.toBeInTheDocument();
    expect(await storedIds()).toEqual([...expected].sort());
  }

  await page.getByRole('heading', { name: 'Workspace home' }).hover();
  await page.viewport(320, 800);
  expect(innerWidth).toBe(320);
  const warning = within(notifications).getByRole('dialog');
  expect(warning.textContent).toContain(last.documentPath);
  const discard = within(warning).getByRole('button', { name: DISCARD });
  await waitForWarningLayout(notifications);
  const beforeHover = pointerPosition(discard);
  assert(beforeHover, 'Discard is reachable before the pointer enters the warning');
  await page.elementLocator(discard).hover({ position: beforeHover });
  await waitForWarningLayout(notifications);
  expect(warning.matches(':hover'), 'the pointer remains over the recovery warning').toBe(true);

  const afterHover = pointerPosition(discard);
  assert(
    afterHover,
    'Discard has a hit-tested point after pointer entry. Button bounds: ' +
      JSON.stringify(discard.getBoundingClientRect().toJSON()) +
      ' in ' +
      innerWidth +
      '×' +
      innerHeight,
  );
  await page.elementLocator(discard).click({ position: afterHover });
  await confirmDiscard();
  await expect.element(findWarning(last.documentPath)).not.toBeInTheDocument();
  expect(await storedIds()).toEqual([]);
});

test('can select a recovery copy behind another reflowed warning', async () => {
  const originalViewport = { width: innerWidth, height: innerHeight };
  const failureSignal = new AbortController().signal;
  const unkept = 'Field notes still in this window';
  onTestFinished(async () => {
    clearRecoveryFailure(unkept, failureSignal);
    toast.clearAll();
    cleanup();
    await page.viewport(originalViewport.width, originalViewport.height);
  });
  await page.viewport(580, 800);
  renderWithI18n(
    <>
      <h1>Workspace home</h1>
      <BaseToaster />
    </>,
  );
  await document.fonts.ready;
  const scope = {
    namespace: '/projects/stacked-recovery-notices',
    storageScope: cloudBrainScope(
      'test-account',
      crypto.randomUUID(),
      'https://recovery.example.test',
    ),
  };
  const save = (name: string) =>
    saveRecoveredEdit(scope, {
      documentPath: LONG_PATH + name,
      branch: 'main',
      markdown: name,
      reason: 'document-changed',
      editorKind: 'markdown',
    });
  const selected = await save('Morning notes');
  const other = await save('Evening notes');
  showRecoveryFailure(unkept, failureSignal);
  const region = await screen.findByRole('region', { name: /^Notifications$/ });
  const failure = page
    .elementLocator(region)
    .getByRole('dialog', { name: "Couldn't save a recovery copy" });
  await expect.element(failure).toBeVisible();
  const rear = page
    .elementLocator(region)
    .getByRole('dialog', { name: new RegExp(selected.documentPath) });
  const front = page
    .elementLocator(region)
    .getByRole('dialog', { name: new RegExp(other.documentPath) });
  showRecoveredEdit(scope, selected);
  await expect.element(rear).toBeVisible();
  showRecoveredEdit(scope, other);
  await expect.element(front).toBeVisible();
  const storedIds = async () => (await readRecoveredEdits(scope)).map(({ id }) => id).sort();
  expect(await storedIds()).toEqual([selected.id, other.id].sort());
  const rearDiscard = rear.getByRole('button', { name: DISCARD });
  await front.getByRole('button', { name: DISCARD }).hover();
  await waitForWarningLayout(region);
  assert(
    pointerPosition(rearDiscard.element()),
    'the rear action is reachable at the original width',
  );

  await page.getByRole('heading', { name: 'Workspace home' }).hover();
  await waitForWarningLayout(region);
  await page.viewport(320, 800);
  expect(innerWidth).toBe(320);
  await waitForWarningLayout(region);
  const frontDiscard = front.getByRole('button', { name: DISCARD });
  const beforeHover = pointerPosition(frontDiscard.element());
  assert(beforeHover, 'the front warning has a reachable action before pointer entry');
  await frontDiscard.hover({ position: beforeHover });
  await waitForWarningLayout(region);
  expect(front.element().matches(':hover')).toBe(true);
  const target = pointerPosition(rearDiscard.element());
  assert(target, 'the selected recovery action has a hit-tested point behind the front warning');
  await rearDiscard.click({ position: target });
  await confirmDiscard();
  await expect.element(rear).not.toBeInTheDocument();
  expect(await storedIds()).toEqual([other.id]);
  await failure.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(failure).not.toBeInTheDocument();
  await expect.element(front).toBeVisible();
  expect(await storedIds()).toEqual([other.id]);
  await front.getByRole('button', { name: DISCARD }).click();
  await confirmDiscard();
  await expect.element(front).not.toBeInTheDocument();
  expect(await storedIds()).toEqual([]);
});

test('a keyboard user returns to the tucked recovery action on Keep and a surviving card on Discard', async () => {
  const originalViewport = { width: innerWidth, height: innerHeight };
  onTestFinished(() => page.viewport(originalViewport.width, originalViewport.height));
  const scope = {
    namespace: '/projects/keyboard-recovery',
    storageScope: cloudBrainScope(
      'test-account',
      crypto.randomUUID(),
      'https://recovery.example.test',
    ),
  };
  const stored = await saveRecoveredEdit(scope, {
    documentPath: 'Survey',
    branch: 'main',
    markdown: 'Field notes',
    reason: 'document-changed',
    editorKind: 'markdown',
  });
  onTestFinished(async () => {
    cleanup();
    toast.clearAll();
    await removeRecoveredEdit(scope, stored.id);
  });
  await page.viewport(320, 800);
  await commands.parkPointerOutsideViewport();
  renderWithI18n(<BaseToaster />);
  showRecoveredEdit(scope, stored);
  for (const title of ['Map saved', 'Photos saved', 'Review ready'])
    toast.show({ title, lifetime: { kind: 'until-closed' } });
  const region = page.getByRole('region', { name: 'Notifications' });
  const card = region.getByRole('dialog', { name: /Unsent edits to Survey/ });
  const discard = card.getByRole('button', { name: 'Discard recovery copy' });
  await expect
    .element(region.getByRole('button', { name: 'Show earlier notifications' }))
    .toBeInTheDocument();
  await userEvent.keyboard('{F6}');
  await expect.element(region).toHaveFocus();
  const invoker = discard.element();
  if (!(invoker instanceof HTMLButtonElement)) throw new Error('Expected Discard button');
  const tabOrder = region
    .getByRole('dialog')
    .elements()
    .flatMap((row) => [row, ...page.elementLocator(row).getByRole('button').elements()]);
  expect(tabOrder).toContain(invoker);
  const copy = card.getByRole('button', { name: 'Copy message' }).element();
  expect(tabOrder.slice(0, tabOrder.indexOf(invoker))).toContain(copy);
  for (const stop of tabOrder.slice(0, tabOrder.indexOf(invoker) + 1)) {
    await userEvent.tab();
    expect(stop).toHaveFocus();
  }
  await expect.element(discard).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  const question = page.getByRole('alertdialog', { name: 'Discard the recovery copy of Survey?' });
  const keep = question.getByRole('button', { name: 'Keep copy' });
  await expect.element(keep).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(question).not.toBeInTheDocument();
  await expect.poll(() => document.activeElement === invoker).toBe(true);
  expect(await readRecoveredEdits(scope)).toEqual([stored]);
  await userEvent.keyboard('{Enter}');
  await expect.element(keep).toHaveFocus();
  await question.getByRole('button', { name: 'Discard copy', exact: true }).click();
  await expect.element(card).not.toBeInTheDocument();
  expect(await readRecoveredEdits(scope)).toEqual([]);
  await expect
    .poll(() =>
      region
        .getByRole('dialog')
        .elements()
        .some((row) => row.contains(document.activeElement)),
    )
    .toBe(true);
});

test('a long recovery path can be read without losing the discard controls in a short window', async () => {
  const original = { width: innerWidth, height: innerHeight };
  const scope = {
    namespace: '/projects/short-window',
    storageScope: cloudBrainScope(
      'test-account',
      crypto.randomUUID(),
      'https://recovery.example.test',
    ),
  };
  const documentPath = `${LONG_PATH.repeat(7)}Survey`;
  const edit = await saveRecoveredEdit(scope, {
    documentPath,
    branch: 'main',
    markdown: 'Notes',
    reason: 'edit-refused',
    editorKind: undefined,
  });
  onTestFinished(async () => {
    cleanup();
    toast.clearAll();
    await removeRecoveredEdit(scope, edit.id);
    await page.viewport(original.width, original.height);
  });
  await page.viewport(320, 480);
  renderWithI18n(<BaseToaster />);
  await document.fonts.ready;
  showRecoveredEdit(scope, edit);
  const opener = page.getByRole('button', { name: DISCARD });
  await opener.click();
  const question = page.getByRole('alertdialog');
  const keep = question.getByRole('button', { name: 'Keep copy' });
  const discard = question.getByRole('button', { name: 'Discard copy', exact: true });
  await expect.element(keep).toHaveFocus();
  await Promise.all(
    question
      .element()
      .getAnimations()
      .map((animation) => animation.finished),
  );
  const path = question.getByText(documentPath, { exact: true }).element();
  const text = document.createRange();
  text.selectNodeContents(path);
  const pathEndVisible = (last: boolean) => {
    const lines = Array.from(text.getClientRects());
    const line = last ? lines.at(-1) : lines[0];
    return (
      line !== undefined &&
      path.contains(
        document.elementFromPoint(line.left + line.width / 2, line.top + line.height / 2),
      )
    );
  };
  expect(path.getBoundingClientRect().height).toBeGreaterThan(innerHeight);
  expect(
    pointerPosition(keep.element()),
    'Keep copy has a hit-tested point on opening',
  ).toBeDefined();
  expect(
    pointerPosition(discard.element()),
    'Discard copy has a hit-tested point on opening',
  ).toBeDefined();
  await question.wheel({ delta: { y: -path.scrollHeight } });
  await expect
    .poll(() => pathEndVisible(false), {
      message: 'the start of the path is readable after scrolling up',
    })
    .toBe(true);
  await question.wheel({ delta: { y: path.scrollHeight } });
  await expect
    .poll(() => pathEndVisible(true), {
      message: 'the end of the path is readable after scrolling down',
    })
    .toBe(true);
  await userEvent.tab();
  await expect.element(discard).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(opener).toHaveFocus();
  await opener.click();
  await expect.element(keep).toHaveFocus();
  const point = pointerPosition(discard.element());
  assert(point, 'the confirmed action is reachable without scrolling the button into view');
  await discard.click({ position: point });
  await expect.element(opener).not.toBeInTheDocument();
  expect(await readRecoveredEdits(scope)).toEqual([]);
});
