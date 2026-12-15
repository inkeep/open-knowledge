import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  fence,
  hasRenderedLabel,
  observeDiagramBounds,
  renderDiagramPage,
} from './mermaid-page.test-helper';

test('renders a cold inline diagram without measuring its temporary drawing in the editor document', async () => {
  const label = 'Harbor gate';
  const measurements = new Map<SVGSVGElement, Document>();
  observeDiagramBounds((drawing) => {
    if (hasRenderedLabel(drawing, label)) measurements.set(drawing, drawing.ownerDocument);
  });

  const notes = 'Notes from the harbor survey.';
  const waypoints = Array.from({ length: 20 }, (_, index) =>
    ['```text', `Waypoint ${index + 1}: record the tide level and wind direction.`, '```'].join(
      '\n',
    ),
  );
  await renderDiagramPage(
    [notes, fence(`flowchart LR\nA[${label}] --> B[Survey boat]`), ...waypoints].join('\n\n'),
  );
  const survey = page.getByRole('region', { name: 'Survey page' });
  await expect.element(survey.getByText(notes, { exact: true })).toBeVisible();
  const gate = survey.getByText(label, { exact: true });
  await expect.element(gate).toBeVisible();
  await expect.element(survey.getByText('Survey boat', { exact: true })).toBeVisible();
  const published = gate.element().closest('svg');
  if (published === null) throw new Error('The inline diagram did not publish an SVG');

  const temporaryDrawings = [...measurements].filter(
    ([drawing, owner]) => drawing !== published || owner !== published.ownerDocument,
  );
  expect(
    temporaryDrawings.length,
    'temporary geometry was measured by the browser',
  ).toBeGreaterThan(0);
  const editorDrawings = temporaryDrawings.filter(([, owner]) => owner === published.ownerDocument);
  expect(editorDrawings.length, 'temporary diagram drawings measured in the editor document').toBe(
    0,
  );
});
