import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { MermaidView } from './components/Mermaid';
import {
  fence,
  hasRenderedLabel,
  observeDiagramBounds,
  renderDiagramPage,
} from './mermaid-page.test-helper';

const OPENING_TEXT = 'Notes from the ridge survey.';
const NEARBY_CHART = 'Trailhead';
const DISTANT_CHART = 'Valley route';

function surveyChart(label: string): string {
  const paths = Array.from({ length: 6 }, (_, index) => [
    `  A[${label}] --> B${index}[Station ${index}]`,
    `  B${index} --> C${index}[Record light level ${index}]`,
    `  C${index} --> Z[File record]`,
  ]);
  return ['flowchart LR', ...paths.flat()].join('\n');
}

test('processes a queued edit while an offscreen diagram is still pending', async ({
  onTestFinished,
  signal,
}) => {
  const entrance = renderWithI18n(
    <MermaidView chart={'flowchart LR\n  A[Visitor center] --> B[Entrance]'} />,
  );
  onTestFinished(() => entrance.unmount());
  await expect.element(page.getByText('Visitor center', { exact: true })).toBeVisible();
  signal.throwIfAborted();
  entrance.unmount();

  const input = new MessageChannel();
  const { promise: inputTurn, resolve } = Promise.withResolvers<void>();
  input.port1.onmessage = () => resolve();
  let container: HTMLElement;
  let queued = false;
  let liveMeasurement = false;

  function queueEdit() {
    if (queued) return;
    queued = true;
    input.port2.postMessage(null);
  }

  observeDiagramBounds((chart) => {
    if (queued || container?.contains(chart)) return;
    liveMeasurement =
      hasRenderedLabel(chart, DISTANT_CHART) || hasRenderedLabel(chart, NEARBY_CHART);
    if (liveMeasurement) queueEdit();
  });
  const observer = new MutationObserver(() => {
    if (hasRenderedLabel(container, NEARBY_CHART)) queueEdit();
  });
  onTestFinished(() => {
    observer.disconnect();
    input.port1.close();
    input.port2.close();
  });

  const { editor: survey, viewport } = await renderDiagramPage(
    [
      fence(surveyChart(DISTANT_CHART)),
      OPENING_TEXT,
      fence('flowchart LR\nA[Trailhead] --> B[Survey desk]'),
    ].join('\n\n'),
    '.ProseMirror { display: flex; flex-direction: column } .ProseMirror > :first-child { order: 1; margin-top: 2000px }',
  );
  container = survey.view.dom;
  const distantSection = container.firstElementChild;
  if (!(distantSection instanceof HTMLElement)) throw new Error('Missing distant fence');
  observer.observe(container, { childList: true, subtree: true });
  await inputTurn;
  signal.throwIfAborted();

  const paragraph = page.getByText(OPENING_TEXT, { exact: true }).element();
  const editor = paragraph.closest<HTMLElement>('[contenteditable="true"]');
  const selection = document.getSelection();
  expect(distantSection.getBoundingClientRect().top).toBeGreaterThan(
    viewport.getBoundingClientRect().bottom,
  );
  expect(paragraph.getBoundingClientRect().bottom).toBeLessThan(
    viewport.getBoundingClientRect().bottom,
  );
  if (editor === null || selection === null)
    throw new Error('The opening paragraph must be editable');

  editor.focus({ preventScroll: true });
  selection.selectAllChildren(paragraph);
  selection.collapseToEnd();
  const distantChartFinishedDuringInputWait = hasRenderedLabel(container, DISTANT_CHART);
  // oxlint-disable-next-line typescript/no-deprecated -- Runs the browser's text insertion in the scheduled input task
  expect(document.execCommand('insertText', false, ' Revised.')).toBe(true);
  await expect.element(page.getByText(`${OPENING_TEXT} Revised.`, { exact: true })).toBeVisible();
  expect(
    distantChartFinishedDuringInputWait,
    'an offscreen diagram finished its renderer work before the queued edit ran',
  ).toBe(false);

  expect(liveMeasurement, 'the queued edit was triggered by a real diagram bounds read').toBe(true);
  await expect.element(page.getByText(NEARBY_CHART, { exact: true })).toBeVisible();
  signal.throwIfAborted();
  distantSection.scrollIntoView({ block: 'start' });
  await expect.element(page.getByText(DISTANT_CHART, { exact: true })).toBeVisible();
});
