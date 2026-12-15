import { expect, onTestFinished } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  BRAIN_NOTE_TEXT,
  type BrainWindowOptions,
  openBrainWindow,
} from './brain-window.test-helper';

export function openPaneWindow(
  options: Partial<
    Pick<
      BrainWindowOptions,
      'viewport' | 'brainId' | 'documents' | 'documentText' | 'trashRetentionDays'
    >
  > &
    Pick<BrainWindowOptions, 'terminal' | 'members' | 'answers' | 'answerRequest'> = {},
) {
  return openBrainWindow({
    ...options,
    viewport: options.viewport ?? { width: 1600, height: 900 },
    documents: options.documents ?? ['note.md'],
    threads: [],
  });
}

export async function openPaneDocument() {
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(page.getByText(BRAIN_NOTE_TEXT, { exact: true })).toBeVisible();
}

export function paneButton(name: 'Editor' | 'Agents' | 'Terminal') {
  return page
    .getByRole('group', { name: 'Panels', exact: true })
    .getByRole('button', { name, exact: true });
}

export function paneUnit(pane: 'editor' | 'agents' | 'terminal'): HTMLElement {
  const unit = document.querySelector<HTMLElement>(`[data-dock-unit="${pane}"]`);
  if (unit === null) throw new Error(`The ${pane} pane is missing`);
  return unit;
}

export async function expectPanesFillRow(panes: readonly ('editor' | 'agents' | 'terminal')[]) {
  await expect
    .poll(() => {
      const workspace = document.querySelector('[data-dock-workspace]');
      if (workspace === null) throw new Error('The dock workspace is missing');
      const bounds = workspace.getBoundingClientRect();
      const boxes = panes
        .map((pane) => paneUnit(pane).getBoundingClientRect())
        .sort((a, b) => a.left - b.left);
      const splitterWidth = [
        ...workspace.querySelectorAll(':scope > [role="separator"][aria-orientation="vertical"]'),
      ].reduce((sum, splitter) => sum + splitter.getBoundingClientRect().width, 0);
      const occupied = boxes.reduce((sum, box) => sum + box.width, splitterWidth);
      return {
        fullHeight:
          bounds.height > 0 &&
          boxes.every(
            (box) =>
              box.width > 0 &&
              Math.abs(box.top - bounds.top) <= 1 &&
              Math.abs(box.bottom - bounds.bottom) <= 1,
          ),
        fullWidth:
          bounds.width > 0 &&
          boxes.length > 0 &&
          Math.abs(boxes[0].left - bounds.left) <= 1 &&
          Math.abs(boxes[boxes.length - 1].right - bounds.right) <= 1,
        nonOverlapping: boxes.slice(1).every((box, index) => box.left >= boxes[index].right),
        noExtraGap: Math.abs(occupied - bounds.width) <= 1,
      };
    })
    .toEqual({ fullHeight: true, fullWidth: true, nonOverlapping: true, noExtraGap: true });
}

export function observePaneFrames(panes: readonly ('agents' | 'terminal')[]) {
  const frames: { pane: string; pressed: boolean; visible: boolean; present: boolean }[][] = [];
  const firstFrame = Promise.withResolvers<void>();
  let frame = 0;
  const sample = () => {
    frames.push(
      panes.map((pane) => {
        const button = document.querySelector(`[data-header-pane-button="${pane}"]`);
        const unit = document.querySelector<HTMLElement>(`[data-dock-unit="${pane}"]`);
        const box = unit?.getBoundingClientRect();
        return {
          pane,
          present: button !== null && unit !== null,
          pressed: button?.getAttribute('aria-pressed') === 'true',
          visible:
            unit !== null &&
            box !== undefined &&
            box.width > 0 &&
            box.height > 0 &&
            getComputedStyle(unit).visibility === 'visible' &&
            unit.getClientRects().length > 0,
        };
      }),
    );
    firstFrame.resolve();
    frame = requestAnimationFrame(sample);
  };
  frame = requestAnimationFrame(sample);
  onTestFinished(() => cancelAnimationFrame(frame));
  return {
    ready: firstFrame.promise,
    async assertAgreement() {
      await expect
        .poll(() =>
          panes.every((pane) => {
            const sampled = frames.flat().filter((entry) => entry.pane === pane);
            return (
              sampled.some((entry) => entry.visible) && sampled.some((entry) => !entry.visible)
            );
          }),
        )
        .toBe(true);
      cancelAnimationFrame(frame);
      for (const entries of frames)
        for (const entry of entries) {
          expect(entry.present, `${entry.pane} button in sampled frame`).toBe(true);
          expect(entry.pressed, `${entry.pane} button agrees with its pane`).toBe(entry.visible);
        }
    },
  };
}

export async function runPaneCommand(label: string, id: string) {
  await page
    .getByRole('banner')
    .getByRole('button', { name: /^Search(\s|$)/ })
    .click();
  const input = page
    .getByRole('dialog', { name: 'Workspace Command Palette' })
    .getByRole('combobox');
  await expect.element(input).toBeVisible();
  await input.fill(label);
  const command = page.getByTestId(`command-palette-${id}`);
  await expect.element(command.getByText(label, { exact: true })).toBeVisible();
  await command.click();
}

export async function shrinkTerminalPane(largeSteps: number) {
  const seam = page.getByRole('separator', { name: 'Resize Terminal', exact: true });
  await expect.element(seam).toBeVisible();
  seam.element().focus();
  await expect.element(seam).toHaveFocus();
  for (let step = 0; step < largeSteps; step++)
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
}
