import type { Locator, Page } from '@playwright/test';
import { screenshotBrightness } from './_helpers/card-surface.ts';
import { type ApiHelpers, expect, test } from './_helpers/fixtures.ts';
import { waitForActiveProviderSynced } from './_helpers/provider.ts';
import { switchColorThemeAndSettleFade } from './_helpers/theme-fade.ts';

const scale = 2.625;
test.use({
  channel: 'chromium',
  launchOptions: { args: [`--force-device-scale-factor=${scale}`] },
  deviceScaleFactor: scale,
  viewport: { width: 412, height: 540 },
  colorScheme: 'dark',
  hasTouch: true,
  isMobile: true,
});

async function hasDivider(page: Page, edge: number, centerY: number) {
  const clip = { x: Math.floor(edge) - 3, y: Math.floor(centerY) - 3, width: 6, height: 6 };
  const png = await page.screenshot({ clip, scale: 'device' });
  const width = png.readUInt32BE(16);
  const pixels = await screenshotBrightness(page, png);
  const rows = pixels.length / width;
  let visible = 0;
  for (let offset = 0; offset < pixels.length; offset += width) {
    const row = pixels.slice(offset, offset + width);
    const left = row[0];
    const right = row[width - 1];
    if (
      row.some((value) => value > Math.max(left, right) + 8 || value < Math.min(left, right) - 8)
    ) {
      visible++;
    }
  }
  return visible >= rows * 0.9;
}

async function openSurvey(page: Page, api: ApiHelpers) {
  const doc = 'survey';
  const rows = Array.from(
    { length: 32 },
    (_, i) =>
      `| ${i + 1} | North west | Moderate | Field measurements ${i} | Calibration reading collected on site | Late morning |`,
  );
  await api.seedDocs([
    {
      name: doc,
      markdown: [
        '# Survey',
        '',
        '| Station | Sector | Altitude | Sensor cluster | Inspection note | Window |',
        '| --- | --- | --- | --- | --- | --- |',
        ...rows,
      ].join('\n'),
    },
  ]);
  await page.goto(`/#/${doc}.md`);
  await waitForActiveProviderSynced(page);
  const pane = page.getByTestId('editor-scroll-container');
  const table = pane.getByRole('table');
  const header = table.getByRole('columnheader', { name: 'Altitude' });
  await expect(header).toBeVisible();
  await switchColorThemeAndSettleFade(page, 'solarized');
  await page.evaluate(() => document.fonts.ready);
  await table.evaluate((el) => el.parentElement?.scrollTo({ left: 160, behavior: 'instant' }));
  await expect.poll(() => table.evaluate((el) => el.parentElement?.scrollLeft)).toBeGreaterThan(0);

  return { pane, header };
}

async function dividerPosition(header: Locator) {
  return header.evaluate((cell) => {
    if (!(cell instanceof HTMLTableCellElement) || !cell.offsetParent)
      throw new Error('missing header');
    const box = cell.getBoundingClientRect();
    const body = Array.from(cell.closest('table')?.rows ?? []).find(
      (row) => row.getBoundingClientRect().top > box.bottom + 2,
    );
    if (!body) throw new Error('missing body row below the pinned header');
    const bodyBox = body.cells[cell.cellIndex].getBoundingClientRect();
    return {
      edge: box.right,
      headerY: box.top + box.height / 2,
      bodyEdge: bodyBox.right,
      bodyY: bodyBox.top + 8,
    };
  });
}

async function pinHeader(pane: Locator, header: Locator) {
  await pane.evaluate((el) => el.scrollTo({ top: 260, behavior: 'instant' }));
  await expect
    .poll(async () => {
      const box = await header.boundingBox();
      const scrollport = await pane.boundingBox();
      return box && scrollport ? Math.abs(box.y - scrollport.y) : Infinity;
    })
    .toBeLessThan(2);
}

test('keeps the divider visible between pinned table headers on a fractional-density display', async ({
  page,
  api,
}, info) => {
  const { pane, header } = await openSurvey(page, api);

  async function sample(state: string) {
    const { edge, headerY, bodyY, bodyEdge } = await dividerPosition(header);
    expect(Math.abs(bodyEdge - edge)).toBeLessThan(1);
    await info.attach(state, {
      body: await page.screenshot({ scale: 'device' }),
      contentType: 'image/png',
    });
    expect(await hasDivider(page, bodyEdge, bodyY), `${state}: aligned body divider`).toBe(true);
    expect(await hasDivider(page, edge, headerY), `${state}: header divider`).toBe(true);
  }

  await sample('rest');
  await pinHeader(pane, header);
  await sample('pinned');
});

test('keeps the header fill on both sides of the pinned divider', async ({ page, api }) => {
  const { pane, header } = await openSurvey(page, api);
  await pinHeader(pane, header);
  const { edge, headerY, bodyY, bodyEdge } = await dividerPosition(header);
  expect(Math.abs(bodyEdge - edge)).toBeLessThan(1);

  async function scanRow(y: number) {
    const clip = { x: Math.floor(edge) - 3, y: Math.floor(y), width: 6, height: 1 };
    const png = await page.screenshot({ clip, scale: 'device' });
    return (await screenshotBrightness(page, png)).slice(0, png.readUInt32BE(16));
  }

  const body = await scanRow(bodyY);
  const face = await scanRow(headerY);
  const first = body.findIndex((pixel) => pixel !== body[0]);
  const last = body.findLastIndex((pixel) => pixel !== body[body.length - 1]);
  expect(first).toBeGreaterThan(0);
  expect(last).toBeGreaterThanOrEqual(first);
  expect(last).toBeLessThan(body.length - 1);
  expect(face[0]).not.toBe(body[0]);
  expect(face[face.length - 1]).not.toBe(body[body.length - 1]);
  expect(
    {
      left: [...new Set(face.slice(0, first))],
      right: [...new Set(face.slice(last + 1))],
    },
    'header fill next to the aligned body stroke',
  ).toEqual({
    left: [face[0]],
    right: [face[face.length - 1]],
  });
});
